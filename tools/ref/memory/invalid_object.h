// Stub of the engine's memory/invalid_object.h for the reference harness.
#pragma once

namespace nya_memory
{

template<typename t> t &invalid_object()
{
    static t obj;
    return obj;
}

}
