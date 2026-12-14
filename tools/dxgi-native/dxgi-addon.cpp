#define NAPI_VERSION 8
#include <node_api.h>

namespace {

napi_value GetApiVersion(napi_env env, napi_callback_info)
{
    uint32_t version = 0;
    napi_status status = napi_get_version(env, &version);
    if (status != napi_ok)
        return nullptr;

    napi_value result = nullptr;
    if (napi_create_uint32(env, version, &result) != napi_ok)
        return nullptr;

    return result;
}

napi_value Initialize(napi_env env, napi_value exports)
{
    napi_property_descriptor properties[] = {
        { "getApiVersion", nullptr, GetApiVersion, nullptr, nullptr, nullptr, napi_default, nullptr }
    };

    if (napi_define_properties(env, exports, 1, properties) != napi_ok)
        return nullptr;

    return exports;
}

} // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Initialize)
