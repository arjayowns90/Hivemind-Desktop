# Offline Spelling Dictionary — Sources & Licenses

Hivemind Desktop bundles a single offline English word-list file (`web/spell_dict.txt`) used by the spelling engine (`web/spell.js`) for right-click suggestions and live auto-correct. It runs 100 % locally with no network requests and no third-party npm packages.

## Summary of Sources & Compatibility

`web/spell_dict.txt` is generated from two permissively licensed upstream datasets whose licenses are compatible with this repository's MIT License (no GPL, LGPL, AGPL, or ShareAlike terms):

1. **SCOWL v2 / English Speller Database (ESDB)** (`en-wl/wordlist`, tag `rel-2026.02.25`, size ≤ 60 across American, British `-ise`, British `-ize`, Canadian, and Australian English spellings) — permissive MIT/BSD-style license by Kevin Atkinson, plus Benjamin Titze's permissive license for Australian English. Because the generated list stops at size 60 (never > 80) and does not ship an affix file, the UKACD (> 80) and Ispell affix notices do not apply.
2. **SymSpell English Frequency Dictionary** (`wolfgarbe/SymSpell`, `frequency_dictionary_en_82_765.txt`) — used solely to assign logarithmic frequency bands for ranking suggestions within the same edit distance. Licensed under the MIT License (Wolf Garbe) using frequency counts from the Google Books Ngram Dataset (Creative Commons Attribution 3.0 Unported, CC BY 3.0).

---

## Verbatim Upstream Notices

### 1. SCOWL v2 / English Speller Database (ESDB)

Source: SCOWL / English Speller Database project, <http://wordlist.aspell.net/> (upstream repository `en-wl/wordlist`, release `rel-2026.02.25`)

```text
Copyright 2000-2026 by Kevin Atkinson

Permission to use, copy, modify, distribute, and sell any part of SCOWLv2, or
word lists created from it, is hereby granted without fee, provided that the
above copyright notice appears in all copies and that both the above
copyright notice and this notice appear in supporting documentation.  Kevin
Atkinson makes no representations about the suitability of this database for
any purpose.  It is provided "as is" without express or implied warranty.

SCOWL is derived from many sources, most of which are in the Public Domain.
Data from the Corpus of Contemporary American English (COCA) was also used.

All data from COCA comes from 3-gram data that is not freely available;
however, the usage is within the rights given by the NDA that was signed when
purchasing the data.  More information on COCA is available at
https://www.english-corpora.org/coca/.

The primary source of words for SCOWL comes from 12dicts and ENABLE2K.  Both
are in the Public Domain, but Alan Beale <biljir@pobox.com> deserves special
credit as he is the author of 12dicts and a major contributor to ENABLE2K.  In
addition, he gave me an incredible amount of feedback and created a number of
special lists in order to help improve the overall quality of SCOWL.
```

#### Australian English (`=== AU`)

```text
The initial information for Australian English comes from Benjamin Titze:

  Copyright 2016 by Benjamin Titze

  Permission to use, copy, modify, distribute and sell this array, the
  associated software, and its documentation for any purpose is hereby
  granted without fee, provided that the above copyright notice appears
  in all copies and that both that copyright notice and this permission
  notice appear in supporting documentation. Benjamin Titze makes no
  representations about the suitability of this array for any
  purpose. It is provided "as is" without express or implied warranty.
```

### 2. SymSpell & Google Books Ngram Word Frequencies

Source: SymSpell by Wolf Garbe (upstream repository `wolfgarbe/SymSpell`, file `SymSpell/frequency_dictionary_en_82_765.txt`)

```text
MIT License

Copyright (c) 2018 Wolf Garbe

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Word frequency rankings in SymSpell's frequency list are derived from the **Google Books Ngram Dataset** (Google Books, licensed under **Creative Commons Attribution 3.0 Unported (CC BY 3.0)**, <https://creativecommons.org/licenses/by/3.0/>).
