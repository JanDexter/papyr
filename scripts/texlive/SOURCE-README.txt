Source code offered by this Papyr install
=========================================

Papyr is free software. This directory holds the Corresponding Source for
what this image conveys. Every archive below is served from this server.

papyr-source.tar.gz
    The source of Papyr itself (AGPL-3.0-only): the web app, the relay, and
    the scripts and Dockerfile this image was built with. It is the build
    context of the image, taken before anything was built. It includes
    scripts/fetch-texlive.mjs, scripts/texlive/ (the pinned list of TeX Live
    packages, the engine patch and the licence texts) and the Dockerfile, so
    the TeX files in /texlive/ can be rebuilt from it.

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
    released it (swiftlatexpdftex.js.upstream), the file as this server
    serves it (swiftlatexpdftex.js), and patch-engine.mjs, the script that
    turns one into the other. The change replaces SwiftLaTeX's lookup of TeX
    files on a third-party web service with lookups on this server, and adds
    commands for the compile worker. Nothing else is touched.

The TeX files themselves (/texlive/pdftex/) are TeX Live 2025 files, each
under its own free licence, listed with the licence texts in
/THIRD_PARTY_LICENSES.txt. Their source is the files themselves (TeX
macros, fonts in Type 1 form and font metrics), and the exact archives are
named and SHA-256-pinned in scripts/texlive/texlive-lock.json inside
papyr-source.tar.gz. None of them is modified. Files Papyr generates, and
which are not TeX Live's, are listed in /THIRD_PARTY_LICENSES.txt.

Licence of Papyr: /LICENSE.txt. Notices of everything else:
/THIRD_PARTY_LICENSES.txt.
