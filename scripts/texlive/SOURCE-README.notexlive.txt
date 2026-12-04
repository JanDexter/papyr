Source code offered by this Papyr install
=========================================

Papyr is free software. This directory holds the Corresponding Source for
what this image conveys.

papyr-source.tar.gz
    The source of Papyr itself (AGPL-3.0-only): the web app, the relay, and
    the scripts and Dockerfile this image was built with. It is the build
    context of the image, taken before anything was built.

This image was built without the in-browser TeX engine and TeX files
(--build-arg TEXLIVE=0), so it conveys no SwiftLaTeX or TeX Live code and
there is no further source to offer.

Licence of Papyr: /LICENSE.txt. Notices of everything else:
/THIRD_PARTY_LICENSES.txt.
