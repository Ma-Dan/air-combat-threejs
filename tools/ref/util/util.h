// Stub of the engine's util/util.h for the reference harness.
// Provides only what sound/file.cpp pulls in: nya_memory::memory_reader,
// nya_memory::tmp_buffer_scoped, swap_bytes, assume.
#pragma once

#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <assert.h>
#include <algorithm>

#define assume(expr) assert(expr)

namespace nya_memory
{

class memory_reader
{
public:
    memory_reader(const void *data, size_t size)
        : m_data((const unsigned char *)data), m_size(size), m_offset(0) {}

    template <typename t> t read()
    {
        if (!check_remained(sizeof(t)))
            return t();
        t v;
        memcpy(&v, m_data + m_offset, sizeof(t));
        m_offset += sizeof(t);
        return v;
    }

    bool check_remained(size_t size) const { return size <= m_size - m_offset; }

    bool seek(size_t offset)
    {
        if (offset > m_size)
            return false;
        m_offset = offset;
        return true;
    }

    bool test(const void *data, size_t size)
    {
        if (size > m_size - m_offset)
            return false;
        if (memcmp(m_data + m_offset, data, size) != 0)
            return false;
        m_offset += size;
        return true;
    }

    bool skip(size_t offset) { return seek(m_offset + offset); }

    size_t get_offset() const { return m_offset; }
    size_t get_remained() const { return m_size - m_offset; }
    const void *get_data() const { return m_data + m_offset; }

private:
    const unsigned char *m_data;
    size_t m_size, m_offset;
};

class tmp_buffer_scoped
{
public:
    tmp_buffer_scoped(size_t size) : m_buf(malloc(size ? size : 1)), m_size(size) {}
    ~tmp_buffer_scoped() { free(m_buf); }

    void *get_data(size_t offset = 0) const
    {
        return (unsigned char *)m_buf + offset;
    }
    size_t get_size() const { return m_size; }

private:
    void *m_buf;
    size_t m_size;
};

class tmp_buffer_ref
{
public:
    tmp_buffer_ref() : m_buf(0) {}
    tmp_buffer_ref(size_t size) : m_buf(malloc(size ? size : 1)), m_size(size) {}
    bool allocate(size_t size) { m_buf = realloc(m_buf, size ? size : 1); m_size = size; return m_buf != 0; }
    void free() { ::free(m_buf); m_buf = 0; m_size = 0; }
    void *get_data(size_t offset = 0) const { return (unsigned char *)m_buf + offset; }
    size_t get_size() const { return m_size; }
private:
    void *m_buf;
    size_t m_size = 0;
};

} // namespace nya_memory

inline uint16_t swap_bytes(uint16_t v) { return (uint16_t)(((v & 0xff) << 8) | ((v & 0xff00) >> 8)); }
inline uint32_t swap_bytes(uint32_t v) { return (v >> 24) | ((v << 8) & 0x00FF0000) | ((v >> 8) & 0x0000FF00) | (v << 24); }
inline int16_t swap_bytes(int16_t v) { return (int16_t)swap_bytes((uint16_t)v); }
inline int32_t swap_bytes(int32_t v) { return (int32_t)swap_bytes((uint32_t)v); }
inline float swap_bytes(float v) { uint32_t t = swap_bytes(*(uint32_t *)&v); return *(float *)&t; }
