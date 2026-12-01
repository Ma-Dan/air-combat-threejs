// astcdec - minimal ASTC block decoder driver around ARM's astcenc library.
// Usage: astcdec <width> <height> <block_x> <block_y> <in_blocks.raw> <out_rgba.raw>
// Input is raw ASTC blocks (no container); output is tightly packed RGBA8.
//
// The astcenc library sources are vendored read-only in the iOS game repo
// (/Users/dan/game/open-horizon-ios/deps/astcenc); this tool only links them.

#include "astcenc.h"

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>

int main(int argc, char** argv)
{
    if (argc != 7)
    {
        fprintf(stderr, "usage: %s w h bsx bsy in.raw out.raw\n", argv[0]);
        return 2;
    }

    const unsigned w = (unsigned)strtoul(argv[1], nullptr, 10);
    const unsigned h = (unsigned)strtoul(argv[2], nullptr, 10);
    const unsigned bsx = (unsigned)strtoul(argv[3], nullptr, 10);
    const unsigned bsy = (unsigned)strtoul(argv[4], nullptr, 10);

    FILE* fin = fopen(argv[5], "rb");
    if (!fin) { perror("open in"); return 1; }
    std::vector<uint8_t> blocks;
    {
        uint8_t buf[65536];
        size_t n;
        while ((n = fread(buf, 1, sizeof(buf), fin)) > 0)
            blocks.insert(blocks.end(), buf, buf + n);
    }
    fclose(fin);

    const size_t bx = (w + bsx - 1) / bsx;
    const size_t by = (h + bsy - 1) / bsy;
    if (blocks.size() < bx * by * 16)
    {
        fprintf(stderr, "short input: have %zu need %zu\n", blocks.size(), bx * by * 16);
        return 1;
    }

    astcenc_config cfg;
    astcenc_error err = astcenc_config_init(ASTCENC_PRF_LDR, bsx, bsy, 1,
                                             ASTCENC_PRE_FAST, ASTCENC_FLG_DECOMPRESS_ONLY, &cfg);
    if (err != ASTCENC_SUCCESS) { fprintf(stderr, "config: %s\n", astcenc_get_error_string(err)); return 1; }

    astcenc_context* ctx = nullptr;
    err = astcenc_context_alloc(&cfg, 1, &ctx, nullptr);
    if (err != ASTCENC_SUCCESS) { fprintf(stderr, "alloc: %s\n", astcenc_get_error_string(err)); return 1; }

    std::vector<uint8_t> out((size_t)w * h * 4);
    void* slices[1] = { out.data() };
    astcenc_image img {};
    img.dim_x = w;
    img.dim_y = h;
    img.dim_z = 1;
    img.data_type = ASTCENC_TYPE_U8;
    img.data = slices;
    img.row_stride = 0;

    const astcenc_swizzle swz { ASTCENC_SWZ_R, ASTCENC_SWZ_G, ASTCENC_SWZ_B, ASTCENC_SWZ_A };

    err = astcenc_decompress_image(ctx, blocks.data(), bx * by * 16, &img, &swz, 0);
    if (err != ASTCENC_SUCCESS) { fprintf(stderr, "decompress: %s\n", astcenc_get_error_string(err)); return 1; }

    astcenc_context_free(ctx);

    FILE* fout = fopen(argv[6], "wb");
    if (!fout) { perror("open out"); return 1; }
    fwrite(out.data(), 1, out.size(), fout);
    fclose(fout);
    return 0;
}
