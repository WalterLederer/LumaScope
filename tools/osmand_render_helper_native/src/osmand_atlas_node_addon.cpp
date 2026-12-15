#define NAPI_VERSION 8
#define NAPI_EXTERN
#include <node_api.h>

#include <windows.h>

#include <cstdint>

#include <QCoreApplication>
#include <QFileInfo>
#include <QGuiApplication>
#include <QOffscreenSurface>
#include <QThread>

namespace
{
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

napi_value initializeModule(napi_env env, napi_value exports)
{
    if (!resolveNodeApi())
        return nullptr;

    napi_property_descriptor properties[] = {
        { "getApiVersion", nullptr, getApiVersion, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "getQtRuntimeInfo", nullptr, getQtRuntimeInfo, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "probeQtGuiApplication", nullptr, probeQtGuiApplication, nullptr, nullptr, nullptr, napi_default, nullptr }
    };
    if (g_defineProperties(env, exports, 3, properties) != napi_ok)
        return nullptr;
    return exports;
}
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, initializeModule)
