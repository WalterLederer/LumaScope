cmake_minimum_required(VERSION 3.24)
project(LumaScopeDxgiNative LANGUAGES CXX)

if(NOT WIN32)
  message(FATAL_ERROR "The native DXGI addon is Windows-only.")
endif()

if(NOT MSVC)
  message(FATAL_ERROR "The DXGI Node-API addon currently requires the MSVC toolchain.")
endif()

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

set(NODE_API_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/vendor/node-api-headers")
set(NODE_API_INCLUDE "${NODE_API_ROOT}/include")
set(NODE_API_DEF "${NODE_API_ROOT}/def/node_api.def")

if(NOT EXISTS "${NODE_API_INCLUDE}/node_api.h" OR NOT EXISTS "${NODE_API_DEF}")
  message(FATAL_ERROR "Vendored Node-API headers or Windows import definition are missing.")
endif()

# Node-API is ABI-stable. Compile against API v8 rather than Electron's
# changing internal Node/V8 headers.
set(NODE_API_IMPORT_LIBRARY "${CMAKE_CURRENT_BINARY_DIR}/node_api.lib")
add_custom_command(
  OUTPUT "${NODE_API_IMPORT_LIBRARY}"
  COMMAND "${CMAKE_AR}" "/DEF:${NODE_API_DEF}" /MACHINE:X64 "/OUT:${NODE_API_IMPORT_LIBRARY}"
  DEPENDS "${NODE_API_DEF}"
  VERBATIM
)
add_custom_target(node_api_import_library DEPENDS "${NODE_API_IMPORT_LIBRARY}")

add_library(lumascope-dxgi-native MODULE dxgi-addon.cpp)
add_dependencies(lumascope-dxgi-native node_api_import_library)
target_include_directories(lumascope-dxgi-native PRIVATE "${NODE_API_INCLUDE}")
target_compile_definitions(lumascope-dxgi-native PRIVATE
  UNICODE _UNICODE NOMINMAX WIN32_LEAN_AND_MEAN
  BUILDING_NODE_EXTENSION
  NODE_GYP_MODULE_NAME=lumascope_dxgi
  NAPI_VERSION=8
)
target_link_libraries(lumascope-dxgi-native PRIVATE
  "${NODE_API_IMPORT_LIBRARY}"
  d3d11 dxgi user32 ole32
)
set_target_properties(lumascope-dxgi-native PROPERTIES
  PREFIX ""
  SUFFIX ".node"
  OUTPUT_NAME "lumascope_dxgi"
)
