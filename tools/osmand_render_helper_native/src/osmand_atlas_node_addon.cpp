#define NAPI_VERSION 8
#define NAPI_EXTERN
#include <node_api.h>
#include <cstdio>

#include <windows.h>

#include <cstdint>
#include <atomic>
#include <memory>
#include <cmath>
#include <new>
#include <string>
#include <chrono>

#include <QDebug>
#include <QDir>
#include <QCoreApplication>
#include <QFileInfo>
#include <QGuiApplication>
#include <QOffscreenSurface>
#include <QOpenGLContext>
#include <QOpenGLFramebufferObject>
#include <QOpenGLFunctions>
#include <QSurfaceFormat>
#include <QThread>

#include "osmand_atlas_worker.h"
#include "osmand_atlas_render_service.h"

#include <thread>

namespace
{
std::unique_ptr<QGuiApplication> g_persistentProbeApplication;
std::unique_ptr<QOffscreenSurface> g_persistentProbeSurface;
std::unique_ptr<OsmAndAtlasWorker> g_atlasWorker;
std::atomic<int> g_atlasShutdownStage{0};

bool configureQtPlatformPluginPath(QString& errorMessage)
{
    HMODULE module = nullptr;
    if (!GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            reinterpret_cast<LPCWSTR>(&configureQtPlatformPluginPath),
            &module))
    {
        errorMessage = QStringLiteral("Unable to locate the loaded Atlas addon module");
        return false;
    }

    wchar_t modulePath[32768] = {};
    const auto pathLength = GetModuleFileNameW(module, modulePath, static_cast<DWORD>(sizeof(modulePath) / sizeof(modulePath[0])));
    if (pathLength == 0 || pathLength >= (sizeof(modulePath) / sizeof(modulePath[0])))
    {
        errorMessage = QStringLiteral("Unable to resolve the loaded Atlas addon path");
        return false;
    }

    const auto addonDirectory = QFileInfo(QString::fromWCharArray(modulePath)).absolutePath();
    const auto platformsDirectory = QDir(addonDirectory).filePath(QStringLiteral("platforms"));
    const auto platformPlugin = QDir(platformsDirectory).filePath(QStringLiteral("qwindows.dll"));
    if (!QFileInfo::exists(platformPlugin))
    {
        errorMessage = QStringLiteral("Qt Windows platform plugin is missing: %1").arg(platformPlugin);
        return false;
    }

    // Use the Qt platform plugin built alongside the Qt DLLs shipped with this
    // addon. Do not depend on a developer's PySide6 environment or inherited
    // QT_* variables at application startup.
    qputenv("QT_QPA_PLATFORM_PLUGIN_PATH", QDir::toNativeSeparators(platformsDirectory).toUtf8());
    qputenv("QT_QPA_PLATFORM", "windows");
    return true;
}

decltype(&napi_get_version) g_getVersion = nullptr;
decltype(&napi_create_uint32) g_createUint32 = nullptr;
decltype(&napi_define_properties) g_defineProperties = nullptr;
decltype(&napi_create_object) g_createObject = nullptr;
decltype(&napi_create_string_utf8) g_createStringUtf8 = nullptr;
decltype(&napi_get_boolean) g_getBoolean = nullptr;
decltype(&napi_set_named_property) g_setNamedProperty = nullptr;

bool resolveNodeApi()
{
    const auto runtime = GetModuleHandleW(nullptr);
    if (!runtime)
        return false;

    g_getVersion = reinterpret_cast<decltype(g_getVersion)>(
        GetProcAddress(runtime, "napi_get_version"));
    g_createUint32 = reinterpret_cast<decltype(g_createUint32)>(
        GetProcAddress(runtime, "napi_create_uint32"));
    g_defineProperties = reinterpret_cast<decltype(g_defineProperties)>(
        GetProcAddress(runtime, "napi_define_properties"));
    g_createObject = reinterpret_cast<decltype(g_createObject)>(
        GetProcAddress(runtime, "napi_create_object"));
    g_createStringUtf8 = reinterpret_cast<decltype(g_createStringUtf8)>(
        GetProcAddress(runtime, "napi_create_string_utf8"));
    g_getBoolean = reinterpret_cast<decltype(g_getBoolean)>(
        GetProcAddress(runtime, "napi_get_boolean"));
    g_setNamedProperty = reinterpret_cast<decltype(g_setNamedProperty)>(
        GetProcAddress(runtime, "napi_set_named_property"));

    return g_getVersion && g_createUint32 && g_defineProperties
        && g_createObject && g_createStringUtf8 && g_getBoolean && g_setNamedProperty;
}

bool setBoolean(napi_env env, napi_value target, const char* name, bool value)
{
    napi_value property = nullptr;
    return g_getBoolean(env, value, &property) == napi_ok
        && g_setNamedProperty(env, target, name, property) == napi_ok;
}

bool setString(napi_env env, napi_value target, const char* name, const char* value)
{
    napi_value property = nullptr;
    return g_createStringUtf8(env, value, NAPI_AUTO_LENGTH, &property) == napi_ok
        && g_setNamedProperty(env, target, name, property) == napi_ok;
}

napi_value getApiVersion(napi_env env, napi_callback_info)
{
    std::uint32_t version = 0;
    if (g_getVersion(env, &version) != napi_ok)
        return nullptr;

    napi_value result = nullptr;
    if (g_createUint32(env, version, &result) != napi_ok)
        return nullptr;
    return result;
}

napi_value getAtlasShutdownStatus(napi_env env, napi_callback_info)
{
    static const char* const stages[] = {
        "idle", "queued", "renderer-shutdown-started", "renderer-shutdown-complete",
        "surface-destroy-started", "surface-destroy-complete", "worker-reset-complete",
        "qt-application-reset-complete", "promise-resolved"
    };
    const auto stage = g_atlasShutdownStage.load(std::memory_order_acquire);
    std::string value = stage >= 0 && stage < static_cast<int>(sizeof(stages) / sizeof(stages[0]))
        ? stages[stage] : "unknown";

    if (stage == 2 && g_atlasWorker) {
        const auto workerStage = g_atlasWorker->shutdownStage();
        const auto serviceStage = g_atlasWorker->serviceShutdownStage();
        const auto runStage = g_atlasWorker->runStage();
        const auto entryStage = g_atlasWorker->entryStage();
        const auto queuedTasks = g_atlasWorker->queuedTaskCount();
        const auto nativeThreadState = g_atlasWorker->nativeThreadWaitState();
        const auto nativeThreadExitCode = g_atlasWorker->nativeThreadExitCode();
        const auto nativeThreadId = g_atlasWorker->nativeThreadId();
        static const char* const workerStages[] = {
            "idle", "waiting-for-worker-task", "service-shutdown-running",
            "service-shutdown-returned", "worker-stop-signaled", "worker-joined"
        };
        static const char* const serviceStages[] = {
            "not-started", "make-current-started", "make-current-complete",
            "release-rendering-started", "release-rendering-complete",
            "renderer-reset", "providers-reset", "core-release-deferred-to-application-thread",
            "framebuffer-released", "context-destroy-started", "context-destroy-complete"
        };
        static const char* const runStages[] = {
            "not-started", "thread-started", "waiting-for-task",
            "task-running", "task-completed", "reserved", "thread-exited"
        };
        static const char* const entryStages[] = {
            "not-started", "entry-started", "run-returned", "run-threw"
        };
        const auto workerText = workerStage >= 0 && workerStage < 6
            ? workerStages[workerStage] : "worker-stage-unknown";
        const auto serviceText = serviceStage >= 0 && serviceStage < 11
            ? serviceStages[serviceStage] : "service-stage-unknown";
        value += " [worker=";
        value += workerText;
        value += ", service=";
        value += serviceText;
        value += ", run=";
        value += (runStage >= 0 && runStage < 7) ? runStages[runStage] : "run-stage-unknown";
        value += ", entry=";
        value += (entryStage >= 0 && entryStage < 4) ? entryStages[entryStage] : "entry-stage-unknown";
        value += ", queued=";
        value += std::to_string(queuedTasks);
        value += ", osThread=";
        value += nativeThreadState == 0 ? "exited" : nativeThreadState == 1 ? "running" : nativeThreadState == 2 ? "wait-failed" : "not-joinable";
        value += ", threadId=";
        value += std::to_string(nativeThreadId);
        value += ", exitCode=";
        value += std::to_string(nativeThreadExitCode);
        value += "]";
    }

    napi_value result = nullptr;
    if (g_createStringUtf8(env, value.c_str(), value.size(), &result) != napi_ok)
        return nullptr;
    return result;
}

napi_value getQtRuntimeInfo(napi_env env, napi_callback_info)
{
    napi_value result = nullptr;
    if (g_createObject(env, &result) != napi_ok)
        return nullptr;

    auto* application = QCoreApplication::instance();
    const bool hasCoreApplication = application != nullptr;
    const bool hasGuiApplication = qobject_cast<QGuiApplication*>(application) != nullptr;
    const bool onGuiThread = hasGuiApplication && QThread::currentThread() == application->thread();

    napi_value qtVersion = nullptr;
    if (!setBoolean(env, result, "hasCoreApplication", hasCoreApplication)
        || !setBoolean(env, result, "hasGuiApplication", hasGuiApplication)
        || !setBoolean(env, result, "onGuiThread", onGuiThread)
        || g_createStringUtf8(env, qVersion(), NAPI_AUTO_LENGTH, &qtVersion) != napi_ok
        || g_setNamedProperty(env, result, "qtVersion", qtVersion) != napi_ok)
        return nullptr;

    if (hasGuiApplication) {
        const auto platformName = QGuiApplication::platformName().toUtf8();
        if (!setString(env, result, "platformName", platformName.constData()))
            return nullptr;
    }
    return result;
}

// Diagnostic only: construct Qt's GUI application and an offscreen surface on
// the calling (Electron main) thread, then tear both down before returning.
// No Qt event loop is started and no application object is retained.
napi_value probeQtGuiApplication(napi_env env, napi_callback_info)
{
    napi_value result = nullptr;
    if (g_createObject(env, &result) != napi_ok)
        return nullptr;

    if (QCoreApplication::instance()) {
        setBoolean(env, result, "success", false);
        setString(env, result, "error", "A Qt application already exists in this process");
        return result;
    }

    const auto platformPluginPath = qEnvironmentVariable("QT_QPA_PLATFORM_PLUGIN_PATH");
    if (platformPluginPath.isEmpty()) {
        setBoolean(env, result, "success", false);
        setString(env, result, "error",
            "QT_QPA_PLATFORM_PLUGIN_PATH must point to the Qt platforms plugin directory");
        return result;
    }

    const auto platformPlugin = platformPluginPath + QStringLiteral("/qwindows.dll");
    if (!QFileInfo::exists(platformPlugin)) {
        const auto message = QStringLiteral("Qt Windows platform plugin not found: %1")
            .arg(platformPlugin).toUtf8();
        setBoolean(env, result, "success", false);
        setString(env, result, "error", message.constData());
        return result;
    }

    bool applicationCreated = false;
    bool surfaceValid = false;
    QByteArray platformName;
    {
        char applicationName[] = "LumaScope";
        char* arguments[] = { applicationName, nullptr };
        int argumentCount = 1;
        QGuiApplication application(argumentCount, arguments);
        application.setQuitOnLastWindowClosed(false);
        applicationCreated = QCoreApplication::instance() == &application
            && QThread::currentThread() == application.thread();
        platformName = QGuiApplication::platformName().toUtf8();

        if (applicationCreated) {
            QOffscreenSurface surface;
            surface.create();
            surfaceValid = surface.isValid();
            if (surfaceValid)
                surface.destroy();
        }
    }

    const bool applicationReleased = QCoreApplication::instance() == nullptr;
    const bool success = applicationCreated && surfaceValid && applicationReleased;
    if (!setBoolean(env, result, "success", success)
        || !setBoolean(env, result, "applicationCreatedOnCallingThread", applicationCreated)
        || !setBoolean(env, result, "offscreenSurfaceValid", surfaceValid)
        || !setBoolean(env, result, "applicationReleased", applicationReleased)
        || !setString(env, result, "platformName", platformName.constData()))
        return nullptr;

    if (!success) {
        setString(env, result, "error",
            "Qt GUI application or offscreen surface initialization/cleanup failed");
    }
    return result;
}

// Diagnostic only: create the GUI application and offscreen surface on the
// Electron main thread, then create/use/destroy the OpenGL context on a worker.
// This validates the thread split required by the persistent Atlas service.
napi_value probeQtOpenGlWorkerContext(napi_env env, napi_callback_info)
{
    napi_value result = nullptr;
    if (g_createObject(env, &result) != napi_ok)
        return nullptr;

    if (QCoreApplication::instance()) {
        setBoolean(env, result, "success", false);
        setString(env, result, "error", "A Qt application already exists in this process");
        return result;
    }

    bool applicationCreated = false;
    bool surfaceValid = false;
    bool contextCreated = false;
    bool contextMadeCurrent = false;
    bool framebufferValid = false;
    bool renderCompleted = false;
    QByteArray platformName;
    QByteArray glVendor;
    QByteArray glRenderer;
    QByteArray glVersion;
    QByteArray workerError;

    {
        char applicationName[] = "LumaScope";
        char* arguments[] = { applicationName, nullptr };
        int argumentCount = 1;
        QGuiApplication application(argumentCount, arguments);
        application.setQuitOnLastWindowClosed(false);
        applicationCreated = QCoreApplication::instance() == &application
            && QThread::currentThread() == application.thread();
        platformName = QGuiApplication::platformName().toUtf8();

        if (applicationCreated) {
            QOffscreenSurface surface;
            auto surfaceFormat = QSurfaceFormat::defaultFormat();
            surfaceFormat.setRenderableType(QSurfaceFormat::OpenGL);
            if (surfaceFormat.majorVersion() < 3) {
                surfaceFormat.setVersion(3, 3);
                surfaceFormat.setProfile(QSurfaceFormat::CoreProfile);
            }
            surface.setFormat(surfaceFormat);
            surface.create();
            surfaceValid = surface.isValid();

            if (surfaceValid) {
                std::thread worker([&]() {
                    QOpenGLContext context;
                    context.setFormat(surface.format());
                    contextCreated = context.create();
                    if (!contextCreated) {
                        workerError = "QOpenGLContext::create failed on worker thread";
                        return;
                    }

                    contextMadeCurrent = context.makeCurrent(&surface);
                    if (!contextMadeCurrent) {
                        workerError = "QOpenGLContext::makeCurrent failed on worker thread";
                        return;
                    }

                    glVendor = QByteArray(reinterpret_cast<const char*>(
                        context.functions()->glGetString(GL_VENDOR)));
                    glRenderer = QByteArray(reinterpret_cast<const char*>(
                        context.functions()->glGetString(GL_RENDERER)));
                    glVersion = QByteArray(reinterpret_cast<const char*>(
                        context.functions()->glGetString(GL_VERSION)));

                    {
                        QOpenGLFramebufferObjectFormat framebufferFormat;
                        framebufferFormat.setAttachment(QOpenGLFramebufferObject::CombinedDepthStencil);
                        framebufferFormat.setInternalTextureFormat(GL_RGBA8);
                        QOpenGLFramebufferObject framebuffer(64, 64, framebufferFormat);
                        framebufferValid = framebuffer.isValid() && framebuffer.bind();
                        if (framebufferValid) {
                            auto* functions = context.functions();
                            functions->glViewport(0, 0, 64, 64);
                            functions->glClearColor(0.125f, 0.25f, 0.5f, 1.0f);
                            functions->glClear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT);
                            functions->glFinish();
                            renderCompleted = functions->glGetError() == GL_NO_ERROR;
                            framebuffer.release();
                        }
                    }
                    context.doneCurrent();
                });
                worker.join();
                surface.destroy();
            }
        }
    }

    const bool applicationReleased = QCoreApplication::instance() == nullptr;
    const bool success = applicationCreated && surfaceValid && contextCreated
        && contextMadeCurrent && framebufferValid && renderCompleted && applicationReleased;
    if (!setBoolean(env, result, "success", success)
        || !setBoolean(env, result, "applicationCreatedOnCallingThread", applicationCreated)
        || !setBoolean(env, result, "offscreenSurfaceValid", surfaceValid)
        || !setBoolean(env, result, "workerContextCreated", contextCreated)
        || !setBoolean(env, result, "workerContextMadeCurrent", contextMadeCurrent)
        || !setBoolean(env, result, "framebufferValid", framebufferValid)
        || !setBoolean(env, result, "renderCompleted", renderCompleted)
        || !setBoolean(env, result, "applicationReleased", applicationReleased)
        || !setString(env, result, "platformName", platformName.constData())
        || !setString(env, result, "glVendor", glVendor.constData())
        || !setString(env, result, "glRenderer", glRenderer.constData())
        || !setString(env, result, "glVersion", glVersion.constData())
        || !setString(env, result, "workerError", workerError.constData()))
        return nullptr;

    if (!success)
        setString(env, result, "error", "Qt worker-thread OpenGL initialization or cleanup failed");
    return result;
}


napi_value startQtPersistentRuntimeProbe(napi_env env, napi_callback_info)
{
    napi_value result = nullptr;
    if (g_createObject(env, &result) != napi_ok)
        return nullptr;
    if (g_persistentProbeApplication || g_persistentProbeSurface || QCoreApplication::instance()) {
        setBoolean(env, result, "success", false);
        setString(env, result, "error", "A Qt application or persistent probe already exists");
        return result;
    }

    char applicationName[] = "LumaScope";
    char* arguments[] = { applicationName, nullptr };
    int argumentCount = 1;
    g_persistentProbeApplication = std::make_unique<QGuiApplication>(argumentCount, arguments);
    g_persistentProbeApplication->setQuitOnLastWindowClosed(false);

    auto surface = std::make_unique<QOffscreenSurface>();
    auto format = QSurfaceFormat::defaultFormat();
    format.setRenderableType(QSurfaceFormat::OpenGL);
    if (format.majorVersion() < 3) {
        format.setVersion(3, 3);
        format.setProfile(QSurfaceFormat::CoreProfile);
    }
    surface->setFormat(format);
    surface->create();
    if (!surface->isValid()) {
        surface->destroy();
        surface.reset();
        g_persistentProbeApplication.reset();
        setBoolean(env, result, "success", false);
        setString(env, result, "error", "Persistent QOffscreenSurface creation failed");
        return result;
    }
    g_persistentProbeSurface = std::move(surface);

    bool contextCreated = false;
    bool contextMadeCurrent = false;
    bool framebufferValid = false;
    bool renderCompleted = false;
    QByteArray workerError;
    auto* const workerSurface = g_persistentProbeSurface.get();
    std::thread worker([&]() {
        QOpenGLContext context;
        context.setFormat(workerSurface->format());
        contextCreated = context.create();
        if (!contextCreated) {
            workerError = "QOpenGLContext::create failed on worker";
            return;
        }
        contextMadeCurrent = context.makeCurrent(workerSurface);
        if (!contextMadeCurrent) {
            workerError = "QOpenGLContext::makeCurrent failed on worker";
            return;
        }
        {
            QOpenGLFramebufferObjectFormat framebufferFormat;
            framebufferFormat.setAttachment(QOpenGLFramebufferObject::CombinedDepthStencil);
            framebufferFormat.setInternalTextureFormat(GL_RGBA8);
            QOpenGLFramebufferObject framebuffer(64, 64, framebufferFormat);
            framebufferValid = framebuffer.isValid() && framebuffer.bind();
            if (framebufferValid) {
                auto* functions = context.functions();
                functions->glViewport(0, 0, 64, 64);
                functions->glClearColor(0.125f, 0.25f, 0.5f, 1.0f);
                functions->glClear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT);
                functions->glFinish();
                renderCompleted = functions->glGetError() == GL_NO_ERROR;
                framebuffer.release();
            }
        }
        context.doneCurrent();
    });
    worker.join();

    const bool appRetained = QCoreApplication::instance() == g_persistentProbeApplication.get();
    const bool retainedSurfaceValid = g_persistentProbeSurface && g_persistentProbeSurface->isValid();
    const bool success = contextCreated && contextMadeCurrent && framebufferValid
        && renderCompleted && appRetained && retainedSurfaceValid;
    setBoolean(env, result, "success", success);
    setBoolean(env, result, "applicationRetained", appRetained);
    setBoolean(env, result, "surfaceRetained", retainedSurfaceValid);
    setBoolean(env, result, "workerContextCreated", contextCreated);
    setBoolean(env, result, "workerContextMadeCurrent", contextMadeCurrent);
    setBoolean(env, result, "framebufferValid", framebufferValid);
    setBoolean(env, result, "renderCompleted", renderCompleted);
    setString(env, result, "workerError", workerError.constData());
    if (!success)
        setString(env, result, "error", "Persistent Qt runtime probe failed");
    return result;
}

napi_value shutdownQtPersistentRuntimeProbe(napi_env env, napi_callback_info)
{
    napi_value result = nullptr;
    if (g_createObject(env, &result) != napi_ok)
        return nullptr;
    if (g_persistentProbeApplication
        && QThread::currentThread() != g_persistentProbeApplication->thread()) {
        setBoolean(env, result, "success", false);
        setString(env, result, "error", "Shutdown must run on the Qt GUI thread");
        return result;
    }
    if (g_persistentProbeSurface) {
        g_persistentProbeSurface->destroy();
        g_persistentProbeSurface.reset();
    }
    g_persistentProbeApplication.reset();
    const bool released = QCoreApplication::instance() == nullptr;
    setBoolean(env, result, "success", released);
    setBoolean(env, result, "applicationReleased", released);
    setBoolean(env, result, "surfaceReleased", !g_persistentProbeSurface);
    return result;
}



bool g_atlasShutdownPending = false;
std::size_t g_pendingAtlasRenders = 0;

decltype(&napi_get_cb_info) g_getCbInfo = nullptr;
decltype(&napi_get_value_string_utf16) g_getValueStringUtf16 = nullptr;
decltype(&napi_get_value_int32) g_getValueInt32 = nullptr;
decltype(&napi_get_value_bool) g_getValueBool = nullptr;
decltype(&napi_get_value_double) g_getValueDouble = nullptr;
decltype(&napi_get_array_length) g_getArrayLength = nullptr;
decltype(&napi_get_element) g_getElement = nullptr;
decltype(&napi_create_int32) g_createInt32 = nullptr;
decltype(&napi_create_double) g_createDouble = nullptr;
decltype(&napi_create_buffer_copy) g_createBufferCopy = nullptr;
decltype(&napi_create_error) g_createError = nullptr;
decltype(&napi_throw_type_error) g_throwTypeError = nullptr;
decltype(&napi_throw_error) g_throwError = nullptr;
decltype(&napi_create_promise) g_createPromise = nullptr;
decltype(&napi_resolve_deferred) g_resolveDeferred = nullptr;
decltype(&napi_reject_deferred) g_rejectDeferred = nullptr;
decltype(&napi_create_async_work) g_createAsyncWork = nullptr;
decltype(&napi_queue_async_work) g_queueAsyncWork = nullptr;
decltype(&napi_delete_async_work) g_deleteAsyncWork = nullptr;

bool resolveAtlasApi()
{
    const auto runtime = GetModuleHandleW(nullptr);
    if (!runtime) return false;
#define RESOLVE_NAPI(variable, symbol) variable = reinterpret_cast<decltype(variable)>(GetProcAddress(runtime, symbol))
    RESOLVE_NAPI(g_getCbInfo, "napi_get_cb_info");
    RESOLVE_NAPI(g_getValueStringUtf16, "napi_get_value_string_utf16");
    RESOLVE_NAPI(g_getValueInt32, "napi_get_value_int32");
    RESOLVE_NAPI(g_getValueBool, "napi_get_value_bool");
    RESOLVE_NAPI(g_getValueDouble, "napi_get_value_double");
    RESOLVE_NAPI(g_getArrayLength, "napi_get_array_length");
    RESOLVE_NAPI(g_getElement, "napi_get_element");
    RESOLVE_NAPI(g_createInt32, "napi_create_int32");
    RESOLVE_NAPI(g_createDouble, "napi_create_double");
    RESOLVE_NAPI(g_createBufferCopy, "napi_create_buffer_copy");
    RESOLVE_NAPI(g_createError, "napi_create_error");
    RESOLVE_NAPI(g_throwTypeError, "napi_throw_type_error");
    RESOLVE_NAPI(g_throwError, "napi_throw_error");
    RESOLVE_NAPI(g_createPromise, "napi_create_promise");
    RESOLVE_NAPI(g_resolveDeferred, "napi_resolve_deferred");
    RESOLVE_NAPI(g_rejectDeferred, "napi_reject_deferred");
    RESOLVE_NAPI(g_createAsyncWork, "napi_create_async_work");
    RESOLVE_NAPI(g_queueAsyncWork, "napi_queue_async_work");
    RESOLVE_NAPI(g_deleteAsyncWork, "napi_delete_async_work");
#undef RESOLVE_NAPI
    return g_getCbInfo && g_getValueStringUtf16 && g_getValueInt32 && g_getValueBool
        && g_getValueDouble && g_getArrayLength && g_getElement
        && g_createInt32 && g_createDouble && g_createBufferCopy
        && g_createError && g_throwTypeError && g_throwError
        && g_createPromise && g_resolveDeferred && g_rejectDeferred
        && g_createAsyncWork && g_queueAsyncWork && g_deleteAsyncWork;
}

bool readUtf16(napi_env env, napi_value value, QString& output)
{
    size_t length = 0;
    if (g_getValueStringUtf16(env, value, nullptr, 0, &length) != napi_ok)
        return false;
    std::u16string text(length + 1, u'\0');
    if (g_getValueStringUtf16(env, value, reinterpret_cast<char16_t*>(text.data()),
        text.size(), &length) != napi_ok)
        return false;
    output = QString::fromUtf16(reinterpret_cast<const char16_t*>(text.data()),
        static_cast<qsizetype>(length));
    return true;
}

void rejectAtlasPromise(napi_env env, napi_deferred deferred, const QString& message)
{
    const auto utf8 = message.toUtf8();
    napi_value text = nullptr, error = nullptr;
    if (g_createStringUtf8(env, utf8.constData(), static_cast<size_t>(utf8.size()), &text) == napi_ok
        && g_createError(env, nullptr, text, &error) == napi_ok)
        g_rejectDeferred(env, deferred, error);
}

napi_value initializeAtlas(napi_env env, napi_callback_info info)
{
    size_t argc = 5;
    napi_value argv[5]{};
    if (g_getCbInfo(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 5) {
        g_throwTypeError(env, nullptr, "initialize expects resourcesRoot, styleFile, obfFiles, width and height.");
        return nullptr;
    }
    if (g_atlasWorker || QCoreApplication::instance()) {
        g_throwError(env, nullptr, "The OsmAnd Atlas runtime is already initialized.");
        return nullptr;
    }
    QString resourcesRoot, styleFile;
    if (!readUtf16(env, argv[0], resourcesRoot) || !readUtf16(env, argv[1], styleFile)) {
        g_throwTypeError(env, nullptr, "resourcesRoot and styleFile must be strings.");
        return nullptr;
    }
    std::uint32_t count = 0;
    if (g_getArrayLength(env, argv[2], &count) != napi_ok || count == 0) {
        g_throwTypeError(env, nullptr, "obfFiles must be a non-empty array of file paths.");
        return nullptr;
    }
    QStringList obfFiles;
    for (std::uint32_t i = 0; i < count; ++i) {
        napi_value item = nullptr;
        QString path;
        if (g_getElement(env, argv[2], i, &item) != napi_ok || !readUtf16(env, item, path) || path.isEmpty()) {
            g_throwTypeError(env, nullptr, "Every obfFiles entry must be a non-empty string.");
            return nullptr;
        }
        obfFiles.append(path);
    }
    std::int32_t width = 0, height = 0;
    if (g_getValueInt32(env, argv[3], &width) != napi_ok || g_getValueInt32(env, argv[4], &height) != napi_ok
        || width < 1 || height < 1 || width > 16384 || height > 16384) {
        g_throwTypeError(env, nullptr, "Atlas width and height must be integers between 1 and 16384.");
        return nullptr;
    }

    QString platformError;
    if (!configureQtPlatformPluginPath(platformError)) {
        g_throwError(env, nullptr, platformError.toUtf8().constData());
        return nullptr;
    }

    char applicationName[] = "LumaScope";
    char* arguments[] = { applicationName, nullptr };
    int argumentCount = 1;
    try {
        std::fprintf(stderr, "[Atlas init] creating QGuiApplication\n"); std::fflush(stderr);
        g_persistentProbeApplication = std::make_unique<QGuiApplication>(argumentCount, arguments);
        std::fprintf(stderr, "[Atlas init] QGuiApplication created\n"); std::fflush(stderr);
        g_persistentProbeApplication->setQuitOnLastWindowClosed(false);
        std::fprintf(stderr, "[Atlas init] creating worker\n"); std::fflush(stderr);
        g_atlasWorker = std::make_unique<OsmAndAtlasWorker>();
        std::fprintf(stderr, "[Atlas init] worker created; creating offscreen surface\n"); std::fflush(stderr);
        QString error;
        const bool surfaceCreated = g_atlasWorker->createSurface(error);
        std::fprintf(stderr, "[Atlas init] createSurface returned=%d error=%s\n", surfaceCreated ? 1 : 0, error.toUtf8().constData()); std::fflush(stderr);
        std::fprintf(stderr, "[Atlas init] entering worker initialize\n"); std::fflush(stderr);
        const bool atlasInitialized = surfaceCreated
            && g_atlasWorker->initialize(resourcesRoot, styleFile, obfFiles, width, height, error);
        std::fprintf(stderr, "[Atlas init] worker initialize returned=%d error=%s\n", atlasInitialized ? 1 : 0, error.toUtf8().constData()); std::fflush(stderr);
        if (!atlasInitialized) {
            g_atlasWorker->shutdown();
            g_atlasWorker.reset();
            g_persistentProbeApplication.reset();
            g_throwError(env, nullptr, error.isEmpty() ? "Atlas initialization failed." : error.toUtf8().constData());
            return nullptr;
        }
    } catch (const std::exception& exception) {
        if (g_atlasWorker) { g_atlasWorker->shutdown(); g_atlasWorker.reset(); }
        g_persistentProbeApplication.reset();
        g_throwError(env, nullptr, exception.what());
        return nullptr;
    }
    napi_value result = nullptr;
    if (g_getBoolean(env, true, &result) != napi_ok) return nullptr;
    return result;
}

struct AtlasRenderWork
{
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    double longitude = 0;
    double latitude = 0;
    double zoom = 0;
    double detailZoom = 0;
    int outputWidth = 0;
    int outputHeight = 0;
    std::chrono::steady_clock::time_point queuedAt;
    double nativeQueueWaitMs = 0;
    double nativeRenderMs = 0;
    double nodeBufferCopyMs = 0;
    OsmAndAtlasWorker::RenderResult result;
};

void executeAtlasRender(napi_env, void* data)
{
    auto* task = static_cast<AtlasRenderWork*>(data);
    if (!g_atlasWorker) {
        task->result.errorMessage = QStringLiteral("Atlas runtime is not initialized.");
        return;
    }
    const auto renderStartedAt = std::chrono::steady_clock::now();
    task->nativeQueueWaitMs = std::chrono::duration<double, std::milli>(renderStartedAt - task->queuedAt).count();
    task->result = g_atlasWorker->render(task->longitude, task->latitude, task->zoom, 30000,
        task->detailZoom, task->outputWidth, task->outputHeight);
    task->nativeRenderMs = std::chrono::duration<double, std::milli>(
        std::chrono::steady_clock::now() - renderStartedAt).count();
}

void completeAtlasRender(napi_env env, napi_status status, void* data)
{
    auto* task = static_cast<AtlasRenderWork*>(data);
    if (g_pendingAtlasRenders > 0)
        --g_pendingAtlasRenders;
    if (status != napi_ok || !task->result.success) {
        rejectAtlasPromise(env, task->deferred,
            task->result.errorMessage.isEmpty() ? QStringLiteral("Atlas render was cancelled.") : task->result.errorMessage);
    } else {
        napi_value result = nullptr, pixels = nullptr, width = nullptr, height = nullptr, stride = nullptr, alphaDiagnostics = nullptr;
        napi_value nativeQueueWaitMs = nullptr, nativeRenderMs = nullptr, nodeBufferCopyMs = nullptr;
        void* copied = nullptr;
        const auto size = static_cast<size_t>(task->result.rgba.size());
        const auto bufferCopyStartedAt = std::chrono::steady_clock::now();
        const auto bufferCopyStatus = g_createBufferCopy(env, size, task->result.rgba.constData(), &copied, &pixels);
        task->nodeBufferCopyMs = std::chrono::duration<double, std::milli>(
            std::chrono::steady_clock::now() - bufferCopyStartedAt).count();
        if (g_createObject(env, &result) == napi_ok
            && bufferCopyStatus == napi_ok
            && g_createInt32(env, task->result.width, &width) == napi_ok
            && g_createInt32(env, task->result.height, &height) == napi_ok
            && g_createInt32(env, task->result.stride, &stride) == napi_ok
            && g_createStringUtf8(env, task->result.alphaDiagnostics.toUtf8().constData(), NAPI_AUTO_LENGTH, &alphaDiagnostics) == napi_ok
            && g_createDouble(env, task->nativeQueueWaitMs, &nativeQueueWaitMs) == napi_ok
            && g_createDouble(env, task->nativeRenderMs, &nativeRenderMs) == napi_ok
            && g_createDouble(env, task->nodeBufferCopyMs, &nodeBufferCopyMs) == napi_ok
            && g_setNamedProperty(env, result, "pixels", pixels) == napi_ok
            && g_setNamedProperty(env, result, "width", width) == napi_ok
            && g_setNamedProperty(env, result, "height", height) == napi_ok
            && g_setNamedProperty(env, result, "stride", stride) == napi_ok
            && g_setNamedProperty(env, result, "alphaDiagnostics", alphaDiagnostics) == napi_ok
            && g_setNamedProperty(env, result, "nativeQueueWaitMs", nativeQueueWaitMs) == napi_ok
            && g_setNamedProperty(env, result, "nativeRenderMs", nativeRenderMs) == napi_ok
            && g_setNamedProperty(env, result, "nodeBufferCopyMs", nodeBufferCopyMs) == napi_ok) {
            g_resolveDeferred(env, task->deferred, result);
        g_atlasShutdownStage.store(8, std::memory_order_release);
        } else {
            rejectAtlasPromise(env, task->deferred, QStringLiteral("Could not create the Atlas render result."));
        }
    }
    g_deleteAsyncWork(env, task->work);
    delete task;
}

napi_value renderAtlas(napi_env env, napi_callback_info info)
{
    size_t argc = 6;
    napi_value argv[6]{};
    if (g_getCbInfo(env, info, &argc, argv, nullptr, nullptr) != napi_ok
        || (argc != 3 && argc != 4 && argc != 6)) {
        g_throwTypeError(env, nullptr,
            "render expects longitude, latitude, zoom, optional detailZoom, and optional outputWidth/outputHeight.");
        return nullptr;
    }
    if (!g_atlasWorker || g_atlasShutdownPending) {
        g_throwError(env, nullptr, g_atlasShutdownPending
            ? "Atlas runtime is shutting down."
            : "Atlas runtime is not initialized.");
        return nullptr;
    }
    auto* task = new (std::nothrow) AtlasRenderWork();
    if (!task) { g_throwError(env, nullptr, "Could not allocate Atlas render task."); return nullptr; }
    if (g_getValueDouble(env, argv[0], &task->longitude) != napi_ok
        || g_getValueDouble(env, argv[1], &task->latitude) != napi_ok
        || g_getValueDouble(env, argv[2], &task->zoom) != napi_ok
        || (argc >= 4 && g_getValueDouble(env, argv[3], &task->detailZoom) != napi_ok)
        || (argc == 6 && (g_getValueInt32(env, argv[4], &task->outputWidth) != napi_ok
            || g_getValueInt32(env, argv[5], &task->outputHeight) != napi_ok
            || task->outputWidth < 1 || task->outputHeight < 1))
        || !std::isfinite(task->detailZoom) || task->detailZoom < -0.5 || task->detailZoom > 1.0
        || !std::isfinite(task->longitude) || !std::isfinite(task->latitude) || !std::isfinite(task->zoom)
        || task->longitude < -180.0 || task->longitude > 180.0
        || task->latitude < -90.0 || task->latitude > 90.0 || task->zoom < 0.0 || task->zoom > 31.0) {
        delete task;
        g_throwTypeError(env, nullptr, "Atlas coordinates or zoom are outside valid ranges.");
        return nullptr;
    }
    task->queuedAt = std::chrono::steady_clock::now();
    napi_value promise = nullptr, resourceName = nullptr;
    if (g_createPromise(env, &task->deferred, &promise) != napi_ok
        || g_createStringUtf8(env, "OsmAnd Atlas render", NAPI_AUTO_LENGTH, &resourceName) != napi_ok
        || g_createAsyncWork(env, nullptr, resourceName, executeAtlasRender, completeAtlasRender, task, &task->work) != napi_ok
        || g_queueAsyncWork(env, task->work) != napi_ok) {
        if (task->work) g_deleteAsyncWork(env, task->work);
        delete task;
        g_throwError(env, nullptr, "Could not queue Atlas render.");
        return nullptr;
    }
    ++g_pendingAtlasRenders;
    return promise;
}

napi_value setAtlasRenderMode(napi_env env, napi_callback_info info)
{
    size_t argc = 1; napi_value argv[1]{};
    if (g_getCbInfo(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1) {
        g_throwTypeError(env, nullptr, "setRenderMode expects one mode string: normal, no-labels, or labels-only.");
        return nullptr;
    }
    if (!g_atlasWorker || g_atlasShutdownPending) {
        g_throwError(env, nullptr, g_atlasShutdownPending
            ? "Atlas runtime is shutting down."
            : "Atlas runtime is not initialized.");
        return nullptr;
    }
    if (g_pendingAtlasRenders != 0) {
        g_throwError(env, nullptr, "Wait for all Atlas render promises before changing render mode.");
        return nullptr;
    }
    QString modeName;
    if (!readUtf16(env, argv[0], modeName)) {
        g_throwTypeError(env, nullptr, "setRenderMode expects a mode string.");
        return nullptr;
    }
    OsmAndAtlasRenderMode mode;
    if (modeName == QStringLiteral("normal")) mode = OsmAndAtlasRenderMode::Normal;
    else if (modeName == QStringLiteral("no-labels")) mode = OsmAndAtlasRenderMode::NoLabels;
    else if (modeName == QStringLiteral("labels-only")) mode = OsmAndAtlasRenderMode::LabelsOnly;
    else {
        g_throwTypeError(env, nullptr, "Unsupported Atlas render mode. Expected normal, no-labels, or labels-only.");
        return nullptr;
    }
    QString error;
    if (!g_atlasWorker->setRenderMode(mode, error)) {
        g_throwError(env, nullptr, error.isEmpty() ? "Atlas render mode change failed." : error.toUtf8().constData());
        return nullptr;
    }
    napi_value result = nullptr;
    g_getBoolean(env, true, &result);
    return result;
}


napi_value setActiveObfMapsAtlas(napi_env env, napi_callback_info info)
{
    size_t argc = 1;
    napi_value argv[1]{};
    if (g_getCbInfo(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1) {
        g_throwTypeError(env, nullptr, "setActiveObfMaps expects an array of OBF file paths.");
        return nullptr;
    }
    if (!g_atlasWorker || g_atlasShutdownPending) {
        g_throwError(env, nullptr, g_atlasShutdownPending
            ? "Atlas runtime is shutting down."
            : "Atlas runtime is not initialized.");
        return nullptr;
    }
    if (g_pendingAtlasRenders != 0) {
        g_throwError(env, nullptr, "Wait for all Atlas render promises before changing active OBF maps.");
        return nullptr;
    }
    bool isArray = false;
    if (napi_is_array(env, argv[0], &isArray) != napi_ok || !isArray) {
        g_throwTypeError(env, nullptr, "setActiveObfMaps expects an array.");
        return nullptr;
    }
    std::uint32_t length = 0;
    if (napi_get_array_length(env, argv[0], &length) != napi_ok || length == 0 || length > 64) {
        g_throwTypeError(env, nullptr, "setActiveObfMaps expects between 1 and 64 OBF paths.");
        return nullptr;
    }
    QStringList obfFiles;
    for (std::uint32_t index = 0; index < length; ++index) {
        napi_value item = nullptr;
        QString obfFile;
        if (napi_get_element(env, argv[0], index, &item) != napi_ok
            || !readUtf16(env, item, obfFile) || obfFile.trimmed().isEmpty()) {
            g_throwTypeError(env, nullptr, "setActiveObfMaps received an invalid OBF file path.");
            return nullptr;
        }
        obfFiles.append(obfFile);
    }
    QString error;
    if (!g_atlasWorker->setActiveObfMaps(obfFiles, error)) {
        g_throwError(env, nullptr, error.isEmpty() ? "Active OBF maps change failed." : error.toUtf8().constData());
        return nullptr;
    }
    napi_value result = nullptr;
    g_getBoolean(env, true, &result);
    return result;
}

napi_value setActiveObfMapAtlas(napi_env env, napi_callback_info info)
{
    size_t argc = 1;
    napi_value argv[1]{};
    if (g_getCbInfo(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 1) {
        g_throwTypeError(env, nullptr, "setActiveObfMap expects one OBF file path.");
        return nullptr;
    }
    QString obfFile;
    if (!readUtf16(env, argv[0], obfFile) || obfFile.trimmed().isEmpty()) {
        g_throwTypeError(env, nullptr, "setActiveObfMap expects a non-empty file path.");
        return nullptr;
    }
    if (!g_atlasWorker || g_atlasShutdownPending || g_pendingAtlasRenders != 0) {
        g_throwError(env, nullptr, "Atlas runtime is unavailable or has pending renders.");
        return nullptr;
    }
    QString error;
    if (!g_atlasWorker->setActiveObfMap(obfFile, error)) {
        g_throwError(env, nullptr, error.isEmpty() ? "Active OBF map change failed." : error.toUtf8().constData());
        return nullptr;
    }
    napi_value result = nullptr;
    g_getBoolean(env, true, &result);
    return result;
}

napi_value resizeAtlas(napi_env env, napi_callback_info info)
{
    size_t argc = 2; napi_value argv[2]{};
    if (g_getCbInfo(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 2) {
        g_throwTypeError(env, nullptr, "resize expects width and height.");
        return nullptr;
    }
    if (!g_atlasWorker) { g_throwError(env, nullptr, "Atlas runtime is not initialized."); return nullptr; }
    std::int32_t width = 0, height = 0;
    if (g_getValueInt32(env, argv[0], &width) != napi_ok || g_getValueInt32(env, argv[1], &height) != napi_ok
        || width < 1 || height < 1 || width > 16384 || height > 16384) {
        g_throwTypeError(env, nullptr, "Atlas dimensions must be integers between 1 and 16384.");
        return nullptr;
    }
    QString error;
    if (!g_atlasWorker->resize(width, height, error)) {
        g_throwError(env, nullptr, error.isEmpty() ? "Atlas resize failed." : error.toUtf8().constData());
        return nullptr;
    }
    napi_value result = nullptr;
    g_getBoolean(env, true, &result);
    return result;
}

struct AtlasShutdownWork
{
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    bool success = false;
    QString errorMessage;
};

void executeAtlasShutdown(napi_env, void* data)
{
    auto* task = static_cast<AtlasShutdownWork*>(data);
    if (g_atlasWorker) {
        g_atlasShutdownStage.store(2, std::memory_order_release);
        g_atlasWorker->shutdownRenderer();
        g_atlasShutdownStage.store(3, std::memory_order_release);
        task->success = true;
    } else {
        task->success = true;
    }
}

void completeAtlasShutdown(napi_env env, napi_status status, void* data)
{
    auto* task = static_cast<AtlasShutdownWork*>(data);
    if (status == napi_ok && task->success && g_atlasWorker) {
        g_atlasShutdownStage.store(4, std::memory_order_release);
        if (!g_atlasWorker->destroySurface(task->errorMessage))
            task->success = false;
        g_atlasShutdownStage.store(5, std::memory_order_release);
        g_atlasWorker.reset();
        g_atlasShutdownStage.store(6, std::memory_order_release);
    }
    if (g_persistentProbeSurface) {
        g_persistentProbeSurface->destroy();
        g_persistentProbeSurface.reset();
    }
    g_persistentProbeApplication.reset();
    g_atlasShutdownStage.store(7, std::memory_order_release);

    napi_value result = nullptr;
    if (status == napi_ok && task->success
        && QCoreApplication::instance() == nullptr
        && g_getBoolean(env, true, &result) == napi_ok) {
        g_resolveDeferred(env, task->deferred, result);
    } else {
        const auto message = task->errorMessage.isEmpty()
            ? QStringLiteral("Atlas shutdown failed.")
            : task->errorMessage;
        rejectAtlasPromise(env, task->deferred, message);
    }
    g_atlasShutdownPending = false;
    g_deleteAsyncWork(env, task->work);
    delete task;
}

napi_value shutdownAtlas(napi_env env, napi_callback_info)
{
    if (g_atlasShutdownPending) {
        g_throwError(env, nullptr, "Atlas shutdown is already pending.");
        return nullptr;
    }
    if (g_pendingAtlasRenders != 0) {
        g_throwError(env, nullptr, "Wait for all Atlas render promises before shutdown.");
        return nullptr;
    }

    napi_value promise = nullptr;
    napi_deferred deferred = nullptr;
    napi_value resourceName = nullptr;
    auto* task = new (std::nothrow) AtlasShutdownWork();
    if (!task) {
        g_throwError(env, nullptr, "Could not allocate Atlas shutdown task.");
        return nullptr;
    }
    if (g_createPromise(env, &deferred, &promise) != napi_ok
        || g_createStringUtf8(env, "OsmAnd Atlas shutdown", NAPI_AUTO_LENGTH, &resourceName) != napi_ok
        || g_createAsyncWork(env, nullptr, resourceName, executeAtlasShutdown,
            completeAtlasShutdown, task, &task->work) != napi_ok) {
        delete task;
        g_throwError(env, nullptr, "Could not create Atlas shutdown task.");
        return nullptr;
    }
    task->deferred = deferred;
    g_atlasShutdownStage.store(1, std::memory_order_release);
    g_atlasShutdownPending = true;
    if (g_queueAsyncWork(env, task->work) != napi_ok) {
        g_atlasShutdownPending = false;
        g_deleteAsyncWork(env, task->work);
        delete task;
        g_throwError(env, nullptr, "Could not queue Atlas shutdown.");
        return nullptr;
    }
    return promise;
}


napi_value initializeModule(napi_env env, napi_value exports)
{
    if (!resolveNodeApi() || !resolveAtlasApi())
        return nullptr;

    napi_property_descriptor properties[] = {
        { "getApiVersion", nullptr, getApiVersion, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "initialize", nullptr, initializeAtlas, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "render", nullptr, renderAtlas, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "resize", nullptr, resizeAtlas, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "setActiveObfMaps", nullptr, setActiveObfMapsAtlas, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "setActiveObfMap", nullptr, setActiveObfMapAtlas, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "setRenderMode", nullptr, setAtlasRenderMode, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "shutdown", nullptr, shutdownAtlas, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "getQtRuntimeInfo", nullptr, getQtRuntimeInfo, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "getAtlasShutdownStatus", nullptr, getAtlasShutdownStatus, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "probeQtGuiApplication", nullptr, probeQtGuiApplication, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "probeQtOpenGlWorkerContext", nullptr, probeQtOpenGlWorkerContext, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "startQtPersistentRuntimeProbe", nullptr, startQtPersistentRuntimeProbe, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "shutdownQtPersistentRuntimeProbe", nullptr, shutdownQtPersistentRuntimeProbe, nullptr, nullptr, nullptr, napi_default, nullptr }
    };
    if (g_defineProperties(env, exports, 13, properties) != napi_ok)
        return nullptr;
    return exports;
}
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, initializeModule)
