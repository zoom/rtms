cmake_minimum_required(VERSION 3.25.1)
project(rtms VERSION 1.2.0 LANGUAGES CXX)

# ===== Build settings =====
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
cmake_policy(SET CMP0091 NEW)

# ===== Debug options =====
option(RTMS_DEBUG "Enable RTMS debug logging for C SDK callbacks" OFF)
if(RTMS_DEBUG)
  add_compile_definitions(RTMS_DEBUG)
  message(STATUS "RTMS debug logging enabled")
endif()

# ===== Platform detection =====
if(APPLE)
  set(RTMS_PLATFORM "darwin")
  if(CMAKE_SYSTEM_PROCESSOR MATCHES "arm64")
    set(RTMS_ARCH "arm64")
  else()
    set(RTMS_ARCH "x64")
  endif()
elseif(UNIX AND NOT APPLE)
  set(RTMS_PLATFORM "linux")
  if(CMAKE_SYSTEM_PROCESSOR MATCHES "aarch64")
    set(RTMS_ARCH "arm64")
  else()
    set(RTMS_ARCH "x64")
  endif()
else()
  message(FATAL_ERROR "Unsupported platform")
endif()

message(STATUS "Building for ${RTMS_PLATFORM}-${RTMS_ARCH}")

# ===== Project structure =====
set(RTMS_SOURCE_DIR "${CMAKE_SOURCE_DIR}/src")
set(RTMS_LIB_DIR "${CMAKE_SOURCE_DIR}/lib")
set(RTMS_PLATFORM_LIB_DIR "${RTMS_LIB_DIR}/${RTMS_PLATFORM}-${RTMS_ARCH}")
# Headers are per-platform: Linux and macOS may ship different SDK releases
# whose headers are NOT ABI-compatible (struct layouts and vtables differ).
# lib/include is the legacy shared location, kept as a fallback.
set(RTMS_PLATFORM_INCLUDE_DIR "${RTMS_PLATFORM_LIB_DIR}/include")
set(RTMS_INCLUDE_DIR "${RTMS_LIB_DIR}/include")

set(RTMS_OUTPUT_DIR "${CMAKE_BINARY_DIR}/${CMAKE_BUILD_TYPE}")
get_filename_component(RTMS_OUTPUT_DIR "${RTMS_OUTPUT_DIR}" ABSOLUTE)

# ===== Library search locations =====
set(RTMS_SEARCH_PATHS
  "${RTMS_PLATFORM_LIB_DIR}"
  "${CMAKE_SOURCE_DIR}/build/Release"
  "${CMAKE_SOURCE_DIR}/build/Debug"
  "$ENV{RTMS_SDK_PATH}"
  "$ENV{LD_LIBRARY_PATH}"
  "/usr/local/lib"
  "/usr/lib"
)

# ===== Locate library and headers =====
# 1.1.x cached these find results, and an existing cache entry turns a NO_CACHE
# find_* into a no-op, which would pin a stale SDK (e.g. legacy lib/include
# headers next to a new library). Drop the 1.1 defaults; explicit overrides go
# through -DRTMS_SDK_INCLUDE_DIR / -DRTMS_SDK_LIBRARY (a custom cached
# RTMS_HEADER_DIR from 1.1 is honoured as RTMS_SDK_INCLUDE_DIR).
if(DEFINED CACHE{RTMS_HEADER_DIR})
  get_filename_component(_rtms_cached_hdr "$CACHE{RTMS_HEADER_DIR}" ABSOLUTE)
  get_filename_component(_rtms_legacy_hdr "${RTMS_INCLUDE_DIR}" ABSOLUTE)
  if(NOT RTMS_SDK_INCLUDE_DIR AND NOT _rtms_cached_hdr STREQUAL _rtms_legacy_hdr
     AND NOT _rtms_cached_hdr MATCHES "RTMS_HEADER_DIR-NOTFOUND")
    set(RTMS_SDK_INCLUDE_DIR "$CACHE{RTMS_HEADER_DIR}")
    message(STATUS "Using cached RTMS_HEADER_DIR=$CACHE{RTMS_HEADER_DIR} as RTMS_SDK_INCLUDE_DIR")
  endif()
  unset(RTMS_HEADER_DIR CACHE)
endif()
if(DEFINED CACHE{RTMS_LIBRARY})
  unset(RTMS_LIBRARY CACHE)
endif()

# RTMS_SDK_INCLUDE_DIR may be passed explicitly (-DRTMS_SDK_INCLUDE_DIR=...).
# Otherwise search without caching: a cached header path survives SDK swaps and
# would silently pair new headers with an old library (or vice versa).
if(RTMS_SDK_INCLUDE_DIR)
  set(RTMS_HEADER_DIR "${RTMS_SDK_INCLUDE_DIR}")
else()
  find_path(RTMS_HEADER_DIR
    NAMES rtms_sdk.h
    PATHS ${RTMS_PLATFORM_INCLUDE_DIR} ${RTMS_INCLUDE_DIR} ${RTMS_SEARCH_PATHS}
    NO_DEFAULT_PATH
    NO_CACHE
    DOC "RTMS SDK headers"
  )
endif()

# Platform-specific names only: a stale Linux .so left in build/ by a Docker
# build must never be picked up on macOS. NAMES_PER_DIR makes the platform lib
# dir win over later search paths; NO_CACHE avoids pinning a stale SDK.
if(APPLE)
  set(RTMS_LIBRARY_NAMES librtms_sdk.dylib librtmsdk.dylib)
else()
  set(RTMS_LIBRARY_NAMES librtmsdk.so.0)
endif()
if(RTMS_SDK_LIBRARY)
  set(RTMS_LIBRARY "${RTMS_SDK_LIBRARY}")
else()
  find_library(RTMS_LIBRARY
    NAMES ${RTMS_LIBRARY_NAMES}
    NAMES_PER_DIR
    PATHS ${RTMS_SEARCH_PATHS}
    NO_CACHE
    DOC "RTMS SDK library"
  )
endif()

# ===== Test-only build option =====
# When RTMS_BUILD_TESTS=ON the SDK binary is replaced by tests/mock_sdk.cpp,
# so the real library is not required.
option(RTMS_BUILD_TESTS "Build C++ unit tests using the mock SDK (no real SDK binary needed)" OFF)

# Error if not found (skip library check for pure test builds)
if(NOT RTMS_LIBRARY AND NOT RTMS_BUILD_TESTS)
  message(FATAL_ERROR "RTMS SDK library not found. Please install it or specify its location.")
endif()

if(NOT RTMS_HEADER_DIR)
  message(FATAL_ERROR "RTMS SDK headers not found. Please install them or specify their location.")
endif()

# Get library information
get_filename_component(RTMS_LIB_FILENAME ${RTMS_LIBRARY} NAME)
get_filename_component(RTMS_LIB_DIR ${RTMS_LIBRARY} DIRECTORY)

message(STATUS "Found RTMS library: ${RTMS_LIBRARY} (${RTMS_LIB_FILENAME})")
message(STATUS "Found RTMS headers: ${RTMS_HEADER_DIR}")

# ===== SDK API detection =====
# The options-API SDK adds rtms_sdk::set_option() (SRT, protobuf, ALE), on_chat_data
# and rtms_metadata::channel_id, and removes the 'ale' argument from config().
# Detect which API the headers expose so one wrapper source builds against both.
include(CheckCXXSourceCompiles)
set(CMAKE_REQUIRED_INCLUDES "${RTMS_HEADER_DIR}")
set(CMAKE_TRY_COMPILE_TARGET_TYPE STATIC_LIBRARY)   # compile-only probe
unset(RTMS_SDK_OPTIONS_PROBE CACHE)                 # re-probe every configure
check_cxx_source_compiles([=[
  #include "rtms_sdk.h"
  int rtms_probe(rtms_sdk* sdk, rtms_metadata* md) {
    int value = 1;
    const char* channel = md->channel_id;
    (void)channel;
    return sdk->set_option(RTMS_FEATURE_OPT_ALE, &value);
  }
]=] RTMS_SDK_OPTIONS_PROBE)
unset(CMAKE_REQUIRED_INCLUDES)
unset(CMAKE_TRY_COMPILE_TARGET_TYPE)
if(RTMS_SDK_OPTIONS_PROBE)
  set(RTMS_SDK_HAS_OPTIONS 1)
  message(STATUS "RTMS SDK API: options (set_option, SRT/protobuf, chat, channel_id)")
else()
  set(RTMS_SDK_HAS_OPTIONS 0)
  message(STATUS "RTMS SDK API: config with ALE argument (no set_option/chat/channel_id)")
endif()
add_compile_definitions(RTMS_SDK_HAS_OPTIONS=${RTMS_SDK_HAS_OPTIONS})

# ===== Header/library consistency check =====
# Mismatched headers and library compile and link fine but crash at runtime
# (shifted vtable slots, moved struct offsets). Neither toolchain catches it, so
# compare the headers' API generation with the symbols the library exports.
if(RTMS_LIBRARY AND NOT RTMS_BUILD_TESTS)
  find_program(RTMS_NM_TOOL NAMES nm llvm-nm HINTS "${CMAKE_NM}")
  if(RTMS_NM_TOOL)
    execute_process(
      COMMAND ${RTMS_NM_TOOL} -D --defined-only ${RTMS_LIBRARY}
      OUTPUT_VARIABLE RTMS_LIB_SYMBOLS ERROR_QUIET RESULT_VARIABLE RTMS_NM_RESULT)
    if(NOT RTMS_NM_RESULT EQUAL 0 OR RTMS_LIB_SYMBOLS STREQUAL "")
      execute_process(
        COMMAND ${RTMS_NM_TOOL} -g ${RTMS_LIBRARY}
        OUTPUT_VARIABLE RTMS_LIB_SYMBOLS ERROR_QUIET RESULT_VARIABLE RTMS_NM_RESULT)
    endif()
    if(RTMS_NM_RESULT EQUAL 0 AND NOT RTMS_LIB_SYMBOLS STREQUAL "")
      # rtms_sdk::set_option(int, void*) exists only in options-API libraries.
      string(FIND "${RTMS_LIB_SYMBOLS}" "ZN8rtms_sdk10set_optionEiPv" RTMS_SET_OPTION_POS)
      if(RTMS_SET_OPTION_POS GREATER_EQUAL 0)
        set(RTMS_LIB_HAS_OPTIONS 1)
      else()
        set(RTMS_LIB_HAS_OPTIONS 0)
      endif()
      if(NOT RTMS_LIB_HAS_OPTIONS EQUAL RTMS_SDK_HAS_OPTIONS)
        message(FATAL_ERROR
          "RTMS SDK headers and library are from different SDK releases.\n"
          "  headers: ${RTMS_HEADER_DIR} (options API: ${RTMS_SDK_HAS_OPTIONS})\n"
          "  library: ${RTMS_LIBRARY} (options API: ${RTMS_LIB_HAS_OPTIONS})\n"
          "Re-fetch a matching SDK (node scripts/check-deps.js --force), remove legacy lib/include headers "
          "if present, and delete build/ to clear cached SDK paths.")
      endif()
      message(STATUS "RTMS SDK headers and library match (options API: ${RTMS_SDK_HAS_OPTIONS})")
    else()
      message(WARNING "Could not inspect ${RTMS_LIBRARY} with ${RTMS_NM_TOOL}; skipping header/library consistency check")
    endif()
  else()
    message(WARNING "nm not found; skipping RTMS SDK header/library consistency check")
  endif()
endif()

# ===== Set up includes =====
include_directories(${RTMS_HEADER_DIR})
include_directories(${CMAKE_JS_INC})

# ===== Core library sources =====
file(GLOB RTMS_CORE_SOURCES
  "${RTMS_SOURCE_DIR}/rtms.h"
  "${RTMS_SOURCE_DIR}/rtms.cpp"
  "${RTMS_SOURCE_DIR}/rtms_log.h"
  "${RTMS_SOURCE_DIR}/rtms_log.cpp"
)

# Find all .framework directories
file(GLOB FRAMEWORK_DIRS ${RTMS_PLATFORM_LIB_DIR}/*.framework)

# ===== Node.js binding target =====
if(DEFINED CMAKE_JS_VERSION)
  message(STATUS "Building Node.js bindings")

  # Include Node API headers
  include_directories(node_modules/node-addon-api)

  # Enable exceptions
  add_definitions(-DNODE_ADDON_API_CPP_EXCEPTIONS)
  add_definitions(-DNODE_ADDON_API_CPP_EXCEPTIONS_ALL)
  add_definitions(-DNODE_API_SWALLOW_UNHANDLED_EXCEPTIONS=0)

  # Set NAPI version - check multiple sources
  if(DEFINED ENV{npm_config_napi_build_version})
    # Use the version provided by prebuild via npm config
    set(NAPI_VERSION $ENV{npm_config_napi_build_version})
    message(STATUS "Using NAPI version from npm_config_napi_build_version: ${NAPI_VERSION}")
  elseif(DEFINED napi_build_version)
    # Use the version provided as a CMake variable
    set(NAPI_VERSION ${napi_build_version})
    message(STATUS "Using NAPI version from napi_build_version: ${NAPI_VERSION}")
  else()
    # Fall back to a default version
    set(NAPI_VERSION 10)
    message(STATUS "Using default NAPI version: ${NAPI_VERSION}")
  endif()

  add_compile_definitions(NAPI_VERSION=${NAPI_VERSION})

  # Create Node addon
  add_library(${PROJECT_NAME} SHARED
    ${RTMS_CORE_SOURCES}
    "${RTMS_SOURCE_DIR}/node.cpp"
  )

  # Set output properties
  set_target_properties(${PROJECT_NAME} PROPERTIES
    PREFIX ""
    SUFFIX ".node"
    OUTPUT_NAME "rtms"
  )

  # Use @loader_path to make RPATH relative to the binary
  set_target_properties(${PROJECT_NAME} PROPERTIES
    BUILD_WITH_INSTALL_RPATH TRUE
    INSTALL_RPATH "@loader_path"
    MACOSX_RPATH TRUE)


  # Set up direct linking to the RTMS library
  set_property(TARGET ${PROJECT_NAME} APPEND_STRING PROPERTY
    LINK_FLAGS " -L${RTMS_LIB_DIR}")


  # Platform-specific linker settings
  if(${RTMS_PLATFORM} STREQUAL "darwin")
    set(CMAKE_OSX_DEPLOYMENT_TARGET "11.0" CACHE STRING "Minimum OS X deployment version")

    # Convert library name for macOS linking (remove lib prefix and extension)
    string(REGEX REPLACE "^lib" "" RTMS_LIB_NAME_CLEAN ${RTMS_LIB_FILENAME})
    string(REGEX REPLACE "\\.dylib$" "" RTMS_LIB_NAME_CLEAN ${RTMS_LIB_NAME_CLEAN})

    # Link using standard macOS syntax
    target_link_libraries(${PROJECT_NAME} ${CMAKE_JS_LIB} ${RTMS_LIBRARY})


    add_custom_command(
      TARGET ${PROJECT_NAME} POST_BUILD
      COMMAND ${CMAKE_COMMAND} -E copy_directory
      ${RTMS_LIB_DIR}
      ${RTMS_OUTPUT_DIR}
      COMMENT "Copying libraries to output directory"
    )

  # Create tar archives for each .framework directory
  foreach(FRAMEWORK_PATH ${FRAMEWORK_DIRS})
    get_filename_component(FRAMEWORK_NAME ${FRAMEWORK_PATH} NAME)
    add_custom_command(
      WORKING_DIRECTORY ${RTMS_OUTPUT_DIR}
      TARGET ${PROJECT_NAME} POST_BUILD
      COMMAND ${CMAKE_COMMAND} -E tar czf
      "${FRAMEWORK_NAME}.tar.gz"
      "${FRAMEWORK_NAME}"
      COMMENT "Tarring ${FRAMEWORK_NAME} framework for bundling"
    )
  endforeach()


  elseif(${RTMS_PLATFORM} STREQUAL "linux")
    set(CMAKE_SKIP_RPATH TRUE)

    set_property(TARGET ${PROJECT_NAME} APPEND_STRING PROPERTY
      LINK_FLAGS " -Wl,-rpath,'$ORIGIN'")

    # Link using Linux-specific syntax with colon
    target_link_libraries(${PROJECT_NAME} ${CMAKE_JS_LIB} -l:${RTMS_LIB_FILENAME})

    add_custom_command(
      TARGET ${PROJECT_NAME} POST_BUILD
      COMMAND ${CMAKE_COMMAND} -E copy
      ${RTMS_LIBRARY}
      ${RTMS_OUTPUT_DIR}/${RTMS_LIB_FILENAME}
      COMMENT "Copying ${RTMS_LIB_FILENAME} to output directory"
    )
  endif()

    
  # TypeScript is compiled by its own always-run target. As a POST_BUILD step
  # of the native target it only ran when rtms.node relinked, so TS-only
  # changes (index.ts / rtms.d.ts) silently kept a stale build/Release/index.js.
  add_custom_target(${PROJECT_NAME}_tsc ALL
    COMMAND tsc --outDir ${RTMS_OUTPUT_DIR}
    WORKING_DIRECTORY ${CMAKE_SOURCE_DIR}
    COMMENT "Compiling TypeScript files"
    VERBATIM
  )
  add_dependencies(${PROJECT_NAME}_tsc ${PROJECT_NAME})

# ===== Python binding target =====
elseif(DEFINED SKBUILD_PROJECT_NAME)
  message(STATUS "Building Python bindings")

  # Get pybind11
  set(PYBIND11_FINDPYTHON ON)
  find_package(pybind11 CONFIG REQUIRED)

  # Create the Python module
  set(PYTHON_MODULE_NAME "_${PROJECT_NAME}")
  pybind11_add_module(${PYTHON_MODULE_NAME}
    ${RTMS_CORE_SOURCES}
    "${RTMS_SOURCE_DIR}/python.cpp"
  )

  # Platform-specific linker settings
  if(${RTMS_PLATFORM} STREQUAL "darwin")
    # macOS specific settings
    set(CMAKE_OSX_DEPLOYMENT_TARGET "11.0" CACHE STRING "Minimum OS X deployment version")

    
    # Use direct path to library for linking on macOS
    target_link_libraries(${PYTHON_MODULE_NAME} PRIVATE ${RTMS_LIBRARY})
    
    # Set RPATH to @loader_path for macOS
    set_target_properties(${PYTHON_MODULE_NAME} PROPERTIES
      BUILD_WITH_INSTALL_RPATH TRUE
      INSTALL_RPATH "@loader_path"
      MACOSX_RPATH TRUE)
    
    # Copy libraries to output directory
    add_custom_command(
      TARGET ${PYTHON_MODULE_NAME} POST_BUILD
      COMMAND ${CMAKE_COMMAND} -E copy
      ${RTMS_LIBRARY}
      ${CMAKE_CURRENT_BINARY_DIR}/
      COMMENT "Copying ${RTMS_LIB_FILENAME} to output directory"
    )

    file(GLOB DYLIB_FILES ${RTMS_PLATFORM_LIB_DIR}/*.dylib)
    foreach(DYLIB_FILE ${DYLIB_FILES})
      get_filename_component(DYLIB_NAME ${DYLIB_FILE} NAME)
      # Copy to build directory
      add_custom_command(
        TARGET ${PYTHON_MODULE_NAME} POST_BUILD
        COMMAND ${CMAKE_COMMAND} -E copy
        ${DYLIB_FILE}
        ${CMAKE_CURRENT_BINARY_DIR}/${DYLIB_NAME}
        COMMENT "Copying ${DYLIB_NAME} to output directory"
      )
      # Install to package
      install(FILES ${DYLIB_FILE} DESTINATION rtms)
    endforeach()

    foreach(FRAMEWORK_PATH ${FRAMEWORK_DIRS})
      get_filename_component(FRAMEWORK_NAME ${FRAMEWORK_PATH} NAME)
      # Install the entire framework directory
      install(DIRECTORY ${FRAMEWORK_PATH}
              DESTINATION rtms
              USE_SOURCE_PERMISSIONS)
    endforeach()
  else()
    # Linux specific settings
    set_property(TARGET ${PYTHON_MODULE_NAME} APPEND_STRING PROPERTY
      LINK_FLAGS " -L${RTMS_LIB_DIR}")

    # OLD: This escaping doesn't work correctly - produces $$ORIGIN in binary
    # set_property(TARGET ${PYTHON_MODULE_NAME} APPEND_STRING PROPERTY
    #   LINK_FLAGS " -Wl,-rpath,'$$ORIGIN'")

    # NEW: Use set_target_properties for proper RPATH handling
    # Set RPATH to $ORIGIN so the module can find librtmsdk.so.0 in the same directory
    set_target_properties(${PYTHON_MODULE_NAME} PROPERTIES
      BUILD_WITH_INSTALL_RPATH TRUE
      INSTALL_RPATH "$ORIGIN")

    target_link_libraries(${PYTHON_MODULE_NAME} PRIVATE -l:${RTMS_LIB_FILENAME})
  endif()

  # Installation
  install(TARGETS ${PYTHON_MODULE_NAME} DESTINATION rtms)
  install(FILES ${RTMS_LIBRARY} DESTINATION rtms)
# ===== Go binding target (placeholder) =====
elseif(GO)
  message(STATUS "Go bindings not yet implemented")
endif()

# ============================================================================
# C++ Unit Tests
# Uses mock_sdk.cpp in place of the real Zoom SDK binary.
# Configure with: cmake -B build/tests -DRTMS_BUILD_TESTS=ON
# ============================================================================
if(RTMS_BUILD_TESTS)
  message(STATUS "Configuring C++ unit tests (mock SDK)")

  include(FetchContent)
  FetchContent_Declare(
    Catch2
    GIT_REPOSITORY https://github.com/catchorg/Catch2.git
    GIT_TAG        v3.5.3
    GIT_SHALLOW    TRUE
  )
  FetchContent_MakeAvailable(Catch2)

  add_executable(rtms_tests
    "${RTMS_SOURCE_DIR}/rtms.cpp"
    "${RTMS_SOURCE_DIR}/rtms_log.cpp"
    "${CMAKE_SOURCE_DIR}/tests/unit/cpp/mock_sdk.cpp"
    "${CMAKE_SOURCE_DIR}/tests/unit/cpp/test_cpp_wrapper.cpp"
    "${CMAKE_SOURCE_DIR}/tests/unit/cpp/test_sdk_options.cpp"
  )

  # Optional AddressSanitizer + UBSan (catches leaks such as #130 on Linux).
  option(RTMS_TESTS_SANITIZE "Build C++ tests with ASan/UBSan" OFF)
  if(RTMS_TESTS_SANITIZE)
    target_compile_options(rtms_tests PRIVATE -fsanitize=address,undefined -fno-omit-frame-pointer)
    target_link_options(rtms_tests PRIVATE -fsanitize=address,undefined)
  endif()

  target_include_directories(rtms_tests PRIVATE
    ${RTMS_HEADER_DIR}
    ${RTMS_SOURCE_DIR}
    "${CMAKE_SOURCE_DIR}/tests/unit/cpp"
  )

  target_compile_features(rtms_tests PRIVATE cxx_std_20)
  target_link_libraries(rtms_tests PRIVATE Catch2::Catch2WithMain)

  include(CTest)
  list(APPEND CMAKE_MODULE_PATH ${catch2_SOURCE_DIR}/extras)
  include(Catch)
  catch_discover_tests(rtms_tests)
endif()
