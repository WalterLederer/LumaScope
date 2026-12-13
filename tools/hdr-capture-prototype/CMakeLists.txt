cmake_minimum_required(VERSION 3.24)
project(HdrCapturePrototype LANGUAGES CXX)

if(NOT WIN32)
  message(FATAL_ERROR "This prototype is Windows-only.")
endif()

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

find_package(OpenEXR CONFIG REQUIRED)

add_executable(hdr-capture main.cpp)
target_compile_definitions(hdr-capture PRIVATE UNICODE _UNICODE NOMINMAX WIN32_LEAN_AND_MEAN)
target_link_libraries(hdr-capture PRIVATE d3d11 dxgi user32 windowsapp OpenEXR::OpenEXR)

add_executable(dxgi-capture dxgi-main.cpp)
target_compile_definitions(dxgi-capture PRIVATE UNICODE _UNICODE NOMINMAX WIN32_LEAN_AND_MEAN)
target_link_libraries(dxgi-capture PRIVATE d3d11 dxgi user32 OpenEXR::OpenEXR)

add_executable(lumascope-dxgi-loupe dxgi-main.cpp)
target_compile_definitions(lumascope-dxgi-loupe PRIVATE UNICODE _UNICODE NOMINMAX WIN32_LEAN_AND_MEAN LUMASCOPE_DXGI_LOUPE_SERVER_ONLY)
target_link_libraries(lumascope-dxgi-loupe PRIVATE d3d11 dxgi user32)
