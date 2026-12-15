#define NAPI_VERSION 8
#define NAPI_EXTERN
#include <node_api.h>

#include <windows.h>

#include <cstdint>
#include <memory>

#include <QCoreApplication>
#include <QFileInfo>
#include <QGuiApplication>
#include <QOffscreenSurface>
#include <QOpenGLContext>
#include <QOpenGLFramebufferObject>
#include <QOpenGLFunctions>
#include <QSurfaceFormat>
#include <QThread>

#include <thread>

namespace
{
std::unique_ptr<QGuiApplication> g_persistentProbeApplication;
std::unique_ptr<QOffscreenSurface> g_persistentProbeSurface;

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

napi_value initializeModule(napi_env env, napi_value exports)
{
    if (!resolveNodeApi())
        return nullptr;

    napi_property_descriptor properties[] = {
        { "getApiVersion", nullptr, getApiVersion, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "getQtRuntimeInfo", nullptr, getQtRuntimeInfo, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "probeQtGuiApplication", nullptr, probeQtGuiApplication, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "probeQtOpenGlWorkerContext", nullptr, probeQtOpenGlWorkerContext, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "startQtPersistentRuntimeProbe", nullptr, startQtPersistentRuntimeProbe, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "shutdownQtPersistentRuntimeProbe", nullptr, shutdownQtPersistentRuntimeProbe, nullptr, nullptr, nullptr, napi_default, nullptr }
    };
    if (g_defineProperties(env, exports, 6, properties) != napi_ok)
        return nullptr;
    return exports;
}
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, initializeModule)
