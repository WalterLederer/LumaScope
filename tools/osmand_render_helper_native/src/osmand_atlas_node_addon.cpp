#define NAPI_VERSION 8
#define NAPI_EXTERN
#include <node_api.h>

#include <windows.h>

#include <cstdint>

namespace
{
decltype(&napi_get_version) g_getVersion = nullptr;
decltype(&napi_create_uint32) g_createUint32 = nullptr;
decltype(&napi_define_properties) g_defineProperties = nullptr;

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

    return g_getVersion && g_createUint32 && g_defineProperties;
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

napi_value initializeModule(napi_env env, napi_value exports)
{
    if (!resolveNodeApi())
        return nullptr;

    napi_property_descriptor properties[] = {
        { "getApiVersion", nullptr, getApiVersion, nullptr, nullptr, nullptr, napi_default, nullptr }
    };
    if (g_defineProperties(env, exports, 1, properties) != napi_ok)
        return nullptr;
    return exports;
}
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, initializeModule)
