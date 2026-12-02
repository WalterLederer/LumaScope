cmake_minimum_required(VERSION 3.24)

project(garmin_img_render_helper LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_AUTOMOC ON)
set(CMAKE_AUTORCC ON)

set(GPXSEE_ROOT "" CACHE PATH "Pinned GPXSee source checkout")
set(DIST_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../osmand_render_helper_native/dist" CACHE PATH "Helper distribution directory")
set(MINGW_ROOT "" CACHE PATH "MinGW runtime directory")

if(NOT EXISTS "${GPXSEE_ROOT}/src/map/imgmap.cpp")
    message(FATAL_ERROR "GPXSee source is missing. Run git submodule update --init --recursive -- vendor/gpxsee.")
endif()
if(NOT EXISTS "${GPXSEE_ROOT}/common.qrc")
    message(FATAL_ERROR "GPXSee common.qrc is missing from ${GPXSEE_ROOT}.")
endif()

find_package(Qt6 REQUIRED COMPONENTS Core Gui Widgets Network Sql Concurrent)
find_package(ZLIB REQUIRED)

file(GLOB_RECURSE GPXSEE_MAP_SOURCES CONFIGURE_DEPENDS
    "${GPXSEE_ROOT}/src/map/*.cpp"
    "${GPXSEE_ROOT}/src/common/*.cpp"
)
file(GLOB_RECURSE GPXSEE_MAP_HEADERS CONFIGURE_DEPENDS
    "${GPXSEE_ROOT}/src/map/*.h"
    "${GPXSEE_ROOT}/src/common/*.h"
)

add_executable(garmin_img_render_helper
    src/main.cpp
    ${GPXSEE_MAP_SOURCES}
    ${GPXSEE_MAP_HEADERS}
    "${GPXSEE_ROOT}/src/GUI/format.cpp"
    "${GPXSEE_ROOT}/src/GUI/format.h"
    "${GPXSEE_ROOT}/common.qrc"
)

target_include_directories(garmin_img_render_helper PRIVATE "${GPXSEE_ROOT}/src")
target_compile_definitions(garmin_img_render_helper PRIVATE
    APP_NAME="GPXSee"
    APP_VERSION="16.21"
    PLATFORM_STR="LumaScope"
    _USE_MATH_DEFINES
    NOGDI
)
target_link_libraries(garmin_img_render_helper PRIVATE
    Qt6::Core Qt6::Gui Qt6::Widgets Qt6::Network Qt6::Sql Qt6::Concurrent ZLIB::ZLIB
)

set_target_properties(garmin_img_render_helper PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${DIST_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_DEBUG "${DIST_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_RELEASE "${DIST_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_RELWITHDEBINFO "${DIST_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_MINSIZEREL "${DIST_DIR}"
)

if(WIN32)
    set(_windeployqt "${QT_ROOT}/bin/windeployqt.exe")
    if(EXISTS "${_windeployqt}")
        add_custom_command(TARGET garmin_img_render_helper POST_BUILD
            COMMAND "${_windeployqt}" --no-translations --no-system-d3d-compiler --no-opengl-sw "$<TARGET_FILE:garmin_img_render_helper>"
            COMMAND_EXPAND_LISTS VERBATIM
        )
    endif()
    foreach(_mingw_runtime IN ITEMS libgcc_s_seh-1.dll libstdc++-6.dll libwinpthread-1.dll)
        if(EXISTS "${MINGW_ROOT}/bin/${_mingw_runtime}")
            add_custom_command(TARGET garmin_img_render_helper POST_BUILD
                COMMAND "${CMAKE_COMMAND}" -E copy_if_different "${MINGW_ROOT}/bin/${_mingw_runtime}" "${DIST_DIR}/${_mingw_runtime}"
                VERBATIM
            )
        endif()
    endforeach()
elseif(UNIX AND NOT APPLE)
    set_target_properties(garmin_img_render_helper PROPERTIES BUILD_RPATH "$ORIGIN" INSTALL_RPATH "$ORIGIN")
endif()
