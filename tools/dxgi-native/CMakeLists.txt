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
if(NOT EXISTS "${NODE_API_INCLUDE}/node_api.h")
  message(FATAL_ERROR "Vendored Node-API headers are missing.")
endif()

# Resolve Node-API exports dynamically from the current host executable.
# This avoids accidentally loading node.exe as a second runtime in Electron.
add_library(lumascope-dxgi-native MODULE dxgi-addon.cpp)
target_include_directories(lumascope-dxgi-native PRIVATE "${NODE_API_INCLUDE}")
target_compile_definitions(lumascope-dxgi-native PRIVATE
  UNICODE _UNICODE NOMINMAX WIN32_LEAN_AND_MEAN
  BUILDING_NODE_EXTENSION
  NODE_GYP_MODULE_NAME=lumascope_dxgi
  NAPI_VERSION=8
)
target_link_libraries(lumascope-dxgi-native PRIVATE d3d11 d3dcompiler dxgi user32 ole32 oleaut32 windowscodecs)
set_target_properties(lumascope-dxgi-native PROPERTIES
  PREFIX ""
  SUFFIX ".node"
  OUTPUT_NAME "lumascope_dxgi"
)
