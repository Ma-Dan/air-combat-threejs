// Cue-table oracle: compiles the engine's ACTUAL cue-loading path and prints
// the exact in-memory cue table (<cue name> <wave ids...>) for each .acb, so
// the python port (tools/convert.py load_cues) can be diffed against ground
// truth. load_refs + load_cues below are VERBATIM copies from
// sound/sound.cpp:92-140 (only the cues vector element type is spelled out —
// sound.h's pack::cue). cri_utf_table is the engine's real parser
// (containers/cpk.cpp) compiled in as-is.
//
// Build:
//   clang++ -std=c++17 -O0 -g \
//     -I/Users/dan/game/open-horizon-web/tools/ref \
//     -I/Users/dan/game/open-horizon-ios-pack/containers \
//     /Users/dan/game/open-horizon-web/tools/ref/cue_oracle.cpp \
//     /Users/dan/game/open-horizon-ios-pack/containers/cpk.cpp \
//     -o /Users/dan/game/open-horizon-web/tools/ref/build/cue_oracle
//
// Usage: cue_oracle <file.acb> [<file.acb>...]
// Output per cue slot, in engine vector order:
//   <slot index>\t<cue name>\t<wave_id> <wave_id>...

#include "cpk.h"
#include "util/util.h"
#include <cassert>
#include <cstdio>
#include <fstream>
#include <string>
#include <vector>

struct cue
{
    std::string name;
    std::vector<uint16_t> wave_ids;
};

// ---- verbatim from sound/sound.cpp:92-106 ----

static void load_refs(int idx, const cri_utf_table::column &c, std::vector<uint16_t> &ids)
{
    assert(idx<(int)c.values.size());
    auto inds = (uint16_t *)c.values[idx].d.data();
    int count = (int)c.values[idx].d.size() / (sizeof(uint16_t) * 2);
    for (int i = 0; i < count; ++i)
    {
        auto type = swap_bytes(*inds++);
        auto ind = swap_bytes(*inds++);
        if (type == 2)
            load_refs((int)ind, c, ids);
        else if (type == 1)
            ids.push_back(ind);
    }
}

// ---- verbatim from sound/sound.cpp:110-139 ----

static void load_cues(const cri_utf_table &t, std::vector<cue> &cues)
{
    cri_utf_table cnt(t.get_value("CueNameTable").d);
    auto &ct_cn = cnt.get_column("CueName");
    auto &ct_ci = cnt.get_column("CueIndex");

    cri_utf_table ct(t.get_value("CueTable").d);
    auto &ct_id = ct.get_column("CueId");
    //auto &ct_rt = ct.get_column("ReferenceType");
    auto &ct_ri = ct.get_column("ReferenceIndex");

    cri_utf_table st(t.get_value("SynthTable").d);
    auto &st_r = st.get_column("ReferenceItems");

    assert(ct_ci.values.size() == ct_id.values.size());

    cues.resize(ct_id.values.size());

    for (int i = 0; i < (int)cues.size(); ++i)
    {
        assert(ct_ci.values[i].u < cues.size());
        cues[ct_ci.values[i].u].name = ct_cn.values[i].s;

        //assert(ct_id.values[i].u < cues.size());
        //auto &c = cues[ct_id.values[i].u];
        auto &c = cues[i];

        load_refs((int)ct_ri.values[i].u, st_r, c.wave_ids);
    }
}

int main(int argc, char **argv)
{
    if (argc < 2)
    {
        fprintf(stderr, "usage: %s <file.acb> [<file.acb>...]\n", argv[0]);
        return 2;
    }

    for (int a = 1; a < argc; ++a)
    {
        std::ifstream in(argv[a], std::ios::binary);
        if (!in) { perror(argv[a]); return 1; }
        std::vector<char> data((std::istreambuf_iterator<char>(in)),
                                std::istreambuf_iterator<char>());

        cri_utf_table t(data.data(), data.size());
        std::vector<cue> cues;
        load_cues(t, cues);

        fprintf(stdout, "### %s\n", argv[a]);
        for (int i = 0; i < (int)cues.size(); ++i)
        {
            printf("%d\t%s", i, cues[i].name.c_str());
            for (auto w : cues[i].wave_ids)
                printf(" %u", (unsigned)w);
            printf("\n");
        }
    }
    return 0;
}
