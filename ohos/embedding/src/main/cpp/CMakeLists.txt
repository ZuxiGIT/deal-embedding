cmake_minimum_required(VERSION 3.5.0)
project(jsvmhost)

set(NATIVERENDER_ROOT_PATH ${CMAKE_CURRENT_SOURCE_DIR})

include_directories(${NATIVERENDER_ROOT_PATH})

add_library(jsvmhost SHARED jsvmhost.cpp)
set_target_properties(jsvmhost PROPERTIES
    CXX_STANDARD 17
    CXX_STANDARD_REQUIRED ON
    CXX_EXTENSIONS OFF
)

target_link_libraries(jsvmhost PUBLIC libace_napi.z.so libhilog_ndk.z.so libjsvm.so)
