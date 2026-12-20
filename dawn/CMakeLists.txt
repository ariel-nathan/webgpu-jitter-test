cmake_minimum_required(VERSION 3.22)
project(WebGPUJitterTest LANGUAGES C CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
add_subdirectory("${DAWN_SRC}" dawn)

# Load DXC from the Windows SDK DLLs staged beside the addon.
foreach(target dawn_native dawn_native_objects dawn_platform)
    target_compile_definitions(${target} PRIVATE DAWN_USE_BUILT_DXC)
endforeach()
