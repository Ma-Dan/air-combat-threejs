// Reference HCA decoder harness: compiles the ACTUAL engine decoder
// (sound/file.cpp) and decodes an HCA blob to a WAV, so the python port in
// tools/convert.py can be diffed against ground truth.
//
// Build:
//   clang++ -std=c++17 -O0 -g \
//     -I/Users/dan/game/open-horizon-web/tools/ref \
//     -I/Users/dan/game/open-horizon-ios-pack/sound \
//     /Users/dan/game/open-horizon-web/tools/ref/main.cpp \
//     /Users/dan/game/open-horizon-ios-pack/sound/file.cpp \
//     -o /Users/dan/game/open-horizon-web/tools/ref/build/hca_ref
//
// Usage: hca_ref <input.hca> <output.wav>

#define private public
#include "file.h"
#undef private
#include <vector>
#include <cstdio>

namespace sound
{
// layout-identical re-declaration of file.cpp's hsa_bit_stream so the harness
// can drive channel::decode1/decode2 directly and dump intermediate state.
class hsa_bit_stream
{
public:
    hsa_bit_stream(void *data, int size): m_data((unsigned char *)data), m_size(size) {}
    int get_bits(int count)
    {
        while (m_cached_bits < count)
        {
            if (m_pos >= m_size)
                return -1;
            const int b = *(m_data + m_pos++);
            m_bits = (m_bits << 8) | b;
            m_cached_bits += 8;
        }
        const int mask = (1 << count) - 1;
        m_cached_bits -= count;
        return (m_bits >> m_cached_bits) & mask;
    }
    void seek(int offset)
    {
        if (offset > 0 && offset <= m_cached_bits)
        {
            m_cached_bits -= offset;
            return;
        }
        const int position = std::max(m_pos * 8 - m_cached_bits + offset, 0);
        m_cached_bits = 0;
        m_pos = position / 8;
        const int bit_pos = position & 7;
        if (bit_pos)
            get_bits(bit_pos);
    }
public:
    unsigned char *m_data;
    int m_size, m_pos = 0;
    int m_bits = 0, m_cached_bits = 0;
};
} // namespace sound

static void put_u32(FILE *f, uint32_t v) { fwrite(&v, 4, 1, f); }
static void put_u16(FILE *f, uint16_t v) { fwrite(&v, 2, 1, f); }

int main(int argc, char **argv)
{
    if (argc != 3)
    {
        fprintf(stderr, "usage: %s <input.hca> <output.wav>\n", argv[0]);
        return 2;
    }

    FILE *in = fopen(argv[1], "rb");
    if (!in) { perror("open input"); return 1; }
    fseek(in, 0, SEEK_END);
    long sz = ftell(in);
    fseek(in, 0, SEEK_SET);
    std::vector<char> data(sz);
    if (fread(data.data(), 1, sz, in) != (size_t)sz) { perror("read"); return 1; }
    fclose(in);

    sound::file f;
    if (!f.load(data.data(), data.size()))
    {
        fprintf(stderr, "engine decoder rejected the file\n");
        return 1;
    }
    f.limit_channels(2);

    const size_t buf_size = f.get_buf_size();
    const unsigned int length = f.get_length();
    // reconstruct block count the same way cache() does
    // (1024 samples per block, loop_fine for the last one)
    fprintf(stderr, "freq=%u stereo=%d length_ms=%u buf_size=%zu\n",
            f.get_freq(), (int)f.is_stereo(), length, buf_size);

    // decode all blocks, mirroring file::cache()
    std::vector<char> pcm;
    const char *dbg = getenv("HCA_DEBUG");
    FILE *f32 = dbg ? fopen((std::string(argv[2]) + ".f32").c_str(), "wb") : 0;
    FILE *fdgb = dbg ? fopen((std::string(argv[2]) + ".dbg").c_str(), "wb") : 0;
    for (unsigned int i = 0; i < 100000; ++i)
    {
        std::vector<char> block(buf_size);
        size_t n = f.cache_buf(block.data(), i, false);
        if (!n)
            break;
        pcm.insert(pcm.end(), block.begin(), block.begin() + n);

        if (dbg && f32 && fdgb && f.m_hca_data)
        {
            auto &d = *f.m_hca_data.get();
            // manual re-run of hca_data::decode with per-subframe block dumps
            std::vector<char> raw(d.raw_data.begin() + i * d.block_size,
                                  d.raw_data.begin() + (i + 1) * d.block_size);
            sound::hsa_bit_stream bits(raw.data(), (int)d.block_size);
            if (bits.get_bits(16) == 0xFFFF)
            {
                int t = bits.get_bits(9) << 8;
                t -= bits.get_bits(7);
                for (auto &c : d.channels)
                    c.decode1(bits, t);
                FILE *fbase = fopen((std::string(argv[2]) + ".base").c_str(), "a");
                for (auto &c : d.channels)
                    fwrite(c.base, sizeof(float), 0x80, fbase);
                fclose(fbase);
                FILE *fblk = fopen((std::string(argv[2]) + ".blk").c_str(), "a");
                FILE *fpos = fopen((std::string(argv[2]) + ".pos").c_str(), "a");
                for (int s = 0; s < 8; ++s)
                {
                    for (auto &c : d.channels)
                        c.decode2(bits);
                    for (auto &c : d.channels)
                        fwrite(c.block, sizeof(float), 0x80, fblk);
                    fprintf(fpos, "%d\n", bits.m_pos * 8 - bits.m_cached_bits);
                    for (int j = 0; j < (int)d.channels.size() && j < d.limit_channels; ++j)
                        d.channels[j].decode5(s);
                }
                fclose(fblk);
                fclose(fpos);
            }
            for (size_t k = 0; k < d.channels.size() && k < (size_t)d.limit_channels; ++k)
            {
                auto &c = d.channels[k];
                fwrite(c.samples, sizeof(float), 8 * 0x80, f32);
                // decode1 state: value/scale for [0..count) — dump full arrays
                fwrite(c.value, 1, 0x80, fdgb);
                fwrite(c.scale, 1, 0x80, fdgb);
            }
        }
    }
    if (f32) fclose(f32);
    if (fdgb) fclose(fdgb);

    // count channels from buf_size: channels * 1024 * 2
    int channels = (int)(buf_size / (1024 * sizeof(uint16_t)));

    FILE *out = fopen(argv[2], "wb");
    if (!out) { perror("open output"); return 1; }
    fwrite("RIFF", 1, 4, out);
    put_u32(out, (uint32_t)(36 + pcm.size()));
    fwrite("WAVE", 1, 4, out);
    fwrite("fmt ", 1, 4, out);
    put_u32(out, 16);
    put_u16(out, 1);
    put_u16(out, (uint16_t)channels);
    put_u32(out, f.get_freq());
    put_u32(out, f.get_freq() * channels * 2);
    put_u16(out, (uint16_t)(channels * 2));
    put_u16(out, 16);
    fwrite("data", 1, 4, out);
    put_u32(out, (uint32_t)pcm.size());
    fwrite(pcm.data(), 1, pcm.size(), out);
    fclose(out);

    fprintf(stderr, "wrote %s: %zu bytes PCM, %d channels\n",
            argv[2], pcm.size(), channels);
    return 0;
}
