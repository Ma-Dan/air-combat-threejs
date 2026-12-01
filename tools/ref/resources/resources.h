// Stub of the engine's resources/resources.h for the reference harness.
// Only what containers/cpk.cpp pulls in: resource_data, log, provider.
#pragma once

#include <stddef.h>

namespace nya_resources
{

class resource_data
{
public:
    virtual ~resource_data() {}
    virtual size_t get_size() const = 0;
    virtual bool read_chunk(void *data, size_t size, size_t offset = 0) = 0;
    virtual void release() {}
};

class log_stub
{
public:
    template<typename t> log_stub &operator<<(const t &) { return *this; }
};

inline log_stub log() { return log_stub(); }

struct provider
{
    resource_data *access(const char *) { return 0; }
};

inline provider &get_resources_provider()
{
    static provider p;
    return p;
}

}
