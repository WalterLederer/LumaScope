cmake_minimum_required(VERSION 3.24)
project(lumascope_windows_preview_handler LANGUAGES CXX)

if(NOT WIN32)
  message(FATAL_ERROR "The Windows preview host can only be built on Windows.")
endif()

add_executable(lumascope_windows_preview_handler WIN32 src/main.cpp)
target_compile_features(lumascope_windows_preview_handler PRIVATE cxx_std_17)
set_property(TARGET lumascope_windows_preview_handler PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
target_compile_definitions(lumascope_windows_preview_handler PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX _WIN32_WINNT=0x0A00 WINVER=0x0A00)
target_link_libraries(lumascope_windows_preview_handler PRIVATE ole32 oleaut32 shell32 shlwapi advapi32 user32)
set_target_properties(lumascope_windows_preview_handler PROPERTIES
  OUTPUT_NAME "lumascope_windows_preview_handler"
  RUNTIME_OUTPUT_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/stage"
)
foreach(config DEBUG RELEASE RELWITHDEBINFO MINSIZEREL)
  set_target_properties(lumascope_windows_preview_handler PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY_${config} "${CMAKE_CURRENT_SOURCE_DIR}/stage"
  )
endforeach()
