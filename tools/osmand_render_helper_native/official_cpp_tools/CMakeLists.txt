cmake_minimum_required(VERSION 3.21)

project(osmand_render_helper_native LANGUAGES CXX)

if(NOT TARGET OsmAndCoreTools_shared)
    message(FATAL_ERROR "OsmAndCoreTools_shared must be available before building OsmAnd native tools")
endif()

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

find_package(Qt5Core REQUIRED CONFIG)
find_package(Qt5Network REQUIRED CONFIG)
find_package(Qt6 REQUIRED COMPONENTS Core Gui Widgets OpenGL OpenGLWidgets Sql)

# PySide6 supplies the Qt6Sql runtime DLL, but its package layout does not
# always expose the Qt6::Sql imported target to this mixed Qt5/Qt6 build.
if(NOT TARGET Qt6::Sql)
    if(NOT DEFINED QT6_IMPORT_LIB_ROOT OR NOT DEFINED PYSIDE6_ROOT)
        message(FATAL_ERROR "Qt6::Sql is unavailable and Qt6 import/runtime roots were not provided")
    endif()
    set(_qt6_sql_import_library "${QT6_IMPORT_LIB_ROOT}/Qt6Sql.lib")
    set(_qt6_sql_runtime "${PYSIDE6_ROOT}/Qt6Sql.dll")
    if(NOT EXISTS "${_qt6_sql_import_library}" OR NOT EXISTS "${_qt6_sql_runtime}")
        message(FATAL_ERROR "Qt6::Sql fallback requires Qt6Sql.lib and Qt6Sql.dll")
    endif()
    set(_qt6_sql_include_root "${QT6_HEADERS_ROOT}/QtSql")
    if(NOT EXISTS "${QT6_HEADERS_ROOT}/QtCore/QtGlobal" OR NOT EXISTS "${_qt6_sql_include_root}/QSqlDatabase")
        message(FATAL_ERROR "Qt6::Sql fallback requires Qt6 Core and QtSql headers under QT6_HEADERS_ROOT")
    endif()
    add_library(Qt6::Sql SHARED IMPORTED GLOBAL)
    set_target_properties(Qt6::Sql PROPERTIES
        IMPORTED_IMPLIB "${_qt6_sql_import_library}"
        IMPORTED_LOCATION "${_qt6_sql_runtime}"
        INTERFACE_INCLUDE_DIRECTORIES "${QT6_HEADERS_ROOT};${_qt6_sql_include_root}"
        INTERFACE_COMPILE_DEFINITIONS "QT_SQL_LIB;QT_NO_DEBUG"
        INTERFACE_LINK_LIBRARIES Qt6::Core
    )
endif()

# This standalone official-tools workspace is configured independently of the
# repository's primary helper CMake project, so provide the same revision
# metadata definition here as well.
if(NOT DEFINED LUMASCOPE_OSMAND_SDK_REVISION OR LUMASCOPE_OSMAND_SDK_REVISION STREQUAL "")
    set(LUMASCOPE_OSMAND_SDK_REVISION "unknown")
endif()
add_compile_definitions(LUMASCOPE_OSMAND_SDK_REVISION="${LUMASCOPE_OSMAND_SDK_REVISION}")

set(OSMAND_RENDER_HELPER_SOURCE_ROOT "${CMAKE_CURRENT_LIST_DIR}/.." CACHE PATH "Absolute path to the osmand_render_helper_native workspace root")
set(_helper_source_root "${OSMAND_RENDER_HELPER_SOURCE_ROOT}")
set(_helper_src_dir "${_helper_source_root}/src")
if(NOT EXISTS "${_helper_src_dir}/main.cpp")
    message(FATAL_ERROR "Unable to locate helper sources under '${_helper_src_dir}'. Set OSMAND_RENDER_HELPER_SOURCE_ROOT to the workspace helper root.")
endif()

set(_helper_common_sources
    "${_helper_src_dir}/file_system_core_resources_provider.cpp"
    "${_helper_src_dir}/file_system_core_resources_provider.h"
    "${_helper_src_dir}/osmand_core_runtime.cpp"
    "${_helper_src_dir}/osmand_core_runtime.h"
    "${_helper_src_dir}/osmand_hillshade_service.cpp"
    "${_helper_src_dir}/osmand_hillshade_service.h"
)

add_executable(osmand_render_helper
    ${_helper_common_sources}
    "${_helper_src_dir}/osmand_render_service.cpp"
    "${_helper_src_dir}/osmand_render_service.h"
    "${_helper_src_dir}/main.cpp"
)

add_executable(osmand_search_helper
    ${_helper_common_sources}
    "${_helper_src_dir}/osmand_search_service.cpp"
    "${_helper_src_dir}/osmand_search_service.h"
    "${_helper_src_dir}/osmand_search_helper.cpp"
)

add_library(osmand_native_widget SHARED
    ${_helper_common_sources}
    "${_helper_src_dir}/osmand_search_service.cpp"
    "${_helper_src_dir}/osmand_search_service.h"
    "${_helper_src_dir}/osmand_native_map_widget.cpp"
    "${_helper_src_dir}/osmand_native_map_widget.h"
    "${_helper_src_dir}/osmand_native_widget_bridge.cpp"
)
 
set(_node_api_include "${_helper_source_root}/../dxgi-native/vendor/node-api-headers/include")
if(NOT EXISTS "${_node_api_include}/node_api.h")
    message(FATAL_ERROR "Vendored Node-API headers are missing: ${_node_api_include}")
endif()

add_library(osmand_atlas_native MODULE
    "${_helper_src_dir}/file_system_core_resources_provider.cpp"
    "${_helper_src_dir}/file_system_core_resources_provider.h"
    "${_helper_src_dir}/osmand_core_runtime.cpp"
    "${_helper_src_dir}/osmand_core_runtime.h"
    "${_helper_src_dir}/osmand_offscreen_gl_context.cpp"
    "${_helper_src_dir}/osmand_offscreen_gl_context.h"
    "${_helper_src_dir}/osmand_atlas_render_service.cpp"
    "${_helper_src_dir}/osmand_atlas_render_service.h"
    "${_helper_src_dir}/osmand_atlas_worker.cpp"
    "${_helper_src_dir}/osmand_atlas_worker.h"
    "${_helper_src_dir}/osmand_atlas_node_addon.cpp"
)

target_include_directories(osmand_atlas_native PRIVATE
    "${_helper_src_dir}"
    "${_node_api_include}"
)

target_compile_definitions(osmand_atlas_native PRIVATE
    UNICODE _UNICODE NOMINMAX WIN32_LEAN_AND_MEAN
    BUILDING_NODE_EXTENSION
    NODE_GYP_MODULE_NAME=lumascope_osmand_atlas
    NAPI_VERSION=8
)

target_link_libraries(osmand_atlas_native PRIVATE
    OsmAndCoreTools_shared
    Qt5::Core
    Qt5::Network
    Qt6::Core
    Qt6::Gui
    Qt6::OpenGL
    Qt6::Sql
    dwrite
)

set_target_properties(osmand_atlas_native PROPERTIES
    PREFIX ""
    SUFFIX ".node"
    OUTPUT_NAME "lumascope_osmand_atlas"
)

# Keep optimized Release behavior while emitting symbols for native shutdown
# stack analysis in Visual Studio.
if(MSVC)
    target_compile_options(osmand_atlas_native PRIVATE /Zi)
    target_link_options(osmand_atlas_native PRIVATE /DEBUG:FULL)
    set_target_properties(osmand_atlas_native PROPERTIES
        PDB_NAME "lumascope_osmand_atlas"
        COMPILE_PDB_NAME "lumascope_osmand_atlas"
    )
endif()

target_include_directories(osmand_render_helper
    PRIVATE
        "${_helper_src_dir}"
)

target_include_directories(osmand_native_widget
    PRIVATE
        "${_helper_src_dir}"
)

target_include_directories(osmand_search_helper
    PRIVATE
        "${_helper_src_dir}"
)

target_link_libraries(osmand_render_helper
    PRIVATE
        OsmAndCoreTools_shared
        Qt5::Core
        Qt5::Network
        Qt6::Sql
)

target_link_libraries(osmand_search_helper
    PRIVATE
        OsmAndCoreTools_shared
        Qt5::Core
        Qt5::Network
        Qt6::Gui
        Qt6::Sql
)

target_link_libraries(osmand_native_widget
    PRIVATE
        OsmAndCoreTools_shared
        Qt5::Core
        Qt5::Network
        Qt6::Core
        Qt6::Gui
        Qt6::Widgets
        Qt6::OpenGL
        Qt6::OpenGLWidgets
        Qt6::Sql
)

set_target_properties(osmand_render_helper PROPERTIES
    OUTPUT_NAME "osmand_render_helper"
)

set_target_properties(osmand_search_helper PROPERTIES
    OUTPUT_NAME "osmand_search_helper"
)

set_target_properties(osmand_native_widget PROPERTIES
    OUTPUT_NAME "osmand_native_widget"
)

function(_copy_target_runtime_dll target_name source_path)
    add_custom_command(TARGET ${target_name} POST_BUILD
        COMMAND "${CMAKE_COMMAND}" -E copy_if_different
            "${source_path}"
            "$<TARGET_FILE_DIR:${target_name}>/"
        VERBATIM
    )
endfunction()

function(_copy_common_runtime_dlls target_name)
    foreach(_qt_target IN ITEMS Qt6::Core Qt6::Network Qt6::Gui Qt6::Widgets Qt6::OpenGL Qt6::OpenGLWidgets Qt6::Sql)
        if(TARGET ${_qt_target})
            _copy_target_runtime_dll(${target_name} "$<TARGET_FILE:${_qt_target}>")
        endif()
    endforeach()

    if(DEFINED OSMAND_MINGW_ROOT)
        set(_helper_mingw_root "${OSMAND_MINGW_ROOT}")
    elseif(DEFINED MINGW_ROOT)
        set(_helper_mingw_root "${MINGW_ROOT}")
    else()
        set(_helper_mingw_root "")
    endif()

    if(_helper_mingw_root)
        foreach(_mingw_runtime IN ITEMS libgcc_s_seh-1.dll libstdc++-6.dll libwinpthread-1.dll)
            if(EXISTS "${_helper_mingw_root}/bin/${_mingw_runtime}")
                _copy_target_runtime_dll(${target_name} "${_helper_mingw_root}/bin/${_mingw_runtime}")
            endif()
        endforeach()
    endif()
endfunction()

_copy_common_runtime_dlls(osmand_render_helper)
_copy_common_runtime_dlls(osmand_search_helper)
_copy_common_runtime_dlls(osmand_native_widget)
_copy_common_runtime_dlls(osmand_atlas_native)
