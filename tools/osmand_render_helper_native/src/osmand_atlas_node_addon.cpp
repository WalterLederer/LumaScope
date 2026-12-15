#define NAPI_VERSION 8
#define NAPI_EXTERN
#include <node_api.h>

#include <windows.h>

#include <cstdint>

#include <QCoreApplication>
#include <QGuiApplication>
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

    napi_value core = nullptr;
    napi_value gui = nullptr;
    napi_value guiThread = nullptr;
    napi_value qtVersion = nullptr;
    if (g_getBoolean(env, hasCoreApplication, &core) != napi_ok
        || g_getBoolean(env, hasGuiApplication, &gui) != napi_ok
        || g_getBoolean(env, onGuiThread, &guiThread) != napi_ok
        || g_createStringUtf8(env, qVersion(), NAPI_AUTO_LENGTH, &qtVersion) != napi_ok
        || g_setNamedProperty(env, result, "hasCoreApplication", core) != napi_ok
        || g_setNamedProperty(env, result, "hasGuiApplication", gui) != napi_ok
        || g_setNamedProperty(env, result, "onGuiThread", guiThread) != napi_ok
        || g_setNamedProperty(env, result, "qtVersion", qtVersion) != napi_ok)
        return nullptr;

    if (hasGuiApplication) {
        napi_value platform = nullptr;
        const auto platformName = QGuiApplication::platformName().toUtf8();
        if (g_createStringUtf8(env, platformName.constData(),
                static_cast<size_t>(platformName.size()), &platform) != napi_ok
            || g_setNamedProperty(env, result, "platformName", platform) != napi_ok)
            return nullptr;
    }
    return result;
}

napi_value initializeModule(napi_env env, napi_value exports)
{
    if (!resolveNodeApi())
        return nullptr;

    napi_property_descriptor properties[] = {
        { "getApiVersion", nullptr, getApiVersion, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "getQtRuntimeInfo", nullptr, getQtRuntimeInfo, nullptr, nullptr, nullptr, napi_default, nullptr }
    };
    if (g_defineProperties(env, exports, 2, properties) != napi_ok)
        return nullptr;
    return exports;
}
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, initializeModule)
