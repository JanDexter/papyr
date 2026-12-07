Source code offered by this Papyr install
=========================================

Papyr is free software. The archives below document and provide the
Corresponding Source for the bundled TeX engine.

The Docker image also provides papyr-source.tar.gz, its build context and
the source of Papyr itself (AGPL-3.0-only). For desktop releases, download
Papyr's source archive from the matching release at
https://github.com/JanDexter/papyr/releases. Both include the build script
scripts/fetch-texlive.mjs and scripts/texlive/ (the pinned list of TeX Live
packages, the engine patch and the licence texts).

swiftlatex-v20022022-source.tar.gz
    The source of the TeX engine in /texlive/engine/ (AGPL-3.0): SwiftLaTeX
    release v20022022, as tagged in https://github.com/SwiftLaTeX/SwiftLaTeX,
    byte for byte what GitHub serves for that tag. Its pdftex.wasm/ directory
    holds the pdfTeX 1.40.21 and BibTeX sources (pdfTeX is GPL-2.0-or-later;
    web2c, xpdf, md5, regex and the other parts keep their own notices in
    the tree) and the Makefile that builds swiftlatexpdftex.wasm and
    swiftlatexpdftex.js with Emscripten. The engine files in /texlive/engine/
    are SwiftLaTeX's published release v20022022 build of that source
    (swiftlatex-v20022022 release zip, SHA-256
    cf5535ffe9cdf42f7c4522e96bba4d33db10c418a7ceb24e5d80504be7de7150),
    except that Papyr changes the JavaScript file as described next. The
    WebAssembly file is not changed.

papyr-engine-patch.tar.gz
    How Papyr changed the engine's JavaScript file: the file as SwiftLaTeX
    released it (swiftlatexpdftex.js.upstream), the bundled file
    (swiftlatexpdftex.js), and patch-engine.mjs, the script that
    turns one into the other. The change replaces SwiftLaTeX's lookup of TeX
    files on a third-party web service with lookups in this install, and adds
    commands for the compile worker. Nothing else is touched.

The TeX files themselves (/texlive/pdftex/) are TeX Live 2025 files, each
under its own free licence, listed with the licence texts in
THIRD_PARTY_LICENSES.txt. Their source is the files themselves (TeX
macros, fonts in Type 1 form and font metrics), and the exact archives are
named and SHA-256-pinned in scripts/texlive/texlive-lock.json.
Files Papyr generates are listed in THIRD_PARTY_LICENSES.txt.

Licence of Papyr: LICENSE.txt. Notices of everything else:
THIRD_PARTY_LICENSES.txt.
