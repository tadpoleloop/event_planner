cmake_minimum_required(VERSION 3.20)
project(idle_events LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(SOURCES cpp/src/model.cpp cpp/src/hybrid.cpp cpp/src/local_search.cpp cpp/src/interval_lp.cpp cpp/src/api.cpp cpp/session/session.cc)
set(FINGERPRINT "")
file(GLOB_RECURSE HASH_INPUTS CONFIGURE_DEPENDS RELATIVE "${CMAKE_SOURCE_DIR}" "cpp/src/*.cpp" "cpp/include/*.hpp" "cpp/session/*.cc" "cpp/session/*.hh")
list(SORT HASH_INPUTS)
foreach(PATH IN LISTS HASH_INPUTS)
    file(SHA256 "${CMAKE_SOURCE_DIR}/${PATH}" HASH)
    string(APPEND FINGERPRINT "${PATH}:${HASH}\n")
endforeach()
string(SHA256 SOURCE_HASH "${FINGERPRINT}")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS ${HASH_INPUTS})

if(EMSCRIPTEN)
    add_executable(idle_events ${SOURCES})
    target_link_options(idle_events PRIVATE --no-entry
        -fexceptions
        "-sMODULARIZE=1" "-sEXPORT_NAME=IdleEventsModule" "-sSINGLE_FILE=1"
        "-sSINGLE_FILE_BINARY_ENCODE=0"
        "-sEXPORTED_FUNCTIONS=['_malloc','_free']"
        "-sALLOW_MEMORY_GROWTH=1" "-sFILESYSTEM=0" "-sENVIRONMENT=web,worker,node"
        "-sEXPORTED_RUNTIME_METHODS=['HEAPU8','UTF8ToString']")
    set_target_properties(idle_events PROPERTIES SUFFIX ".js")
    target_compile_options(idle_events PRIVATE -fexceptions)
else()
    add_library(idle_events SHARED ${SOURCES})
    if(MINGW)
        target_link_options(idle_events PRIVATE -static)
    endif()
endif()
target_include_directories(idle_events PUBLIC cpp/include)
target_compile_definitions(idle_events PRIVATE IDLE_EVENTS_SOURCE_SHA="${SOURCE_HASH}")
if(MSVC)
    target_compile_options(idle_events PRIVATE /W4 /fp:precise)
else()
    target_compile_options(idle_events PRIVATE -Wall -Wextra -Wpedantic)
endif()

