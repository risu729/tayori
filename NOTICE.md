# Third-party notices

[Meta Muse Gadget SDK](https://github.com/meta/muse-gadget-sdk/tree/dfff3ea5e2b97b493b0b6495cb290dd2221662ed/linux)
at
[dfff3ea](https://github.com/meta/muse-gadget-sdk/commit/dfff3ea5e2b97b493b0b6495cb290dd2221662ed)

Copyright (c) Meta Platforms, Inc. and affiliates.

Licensed under the [Apache License, Version 2.0](licenses/muse-gadget-sdk.txt).

The files in [src/muse](src/muse) adapt portions of the Linux SDK to TypeScript,
Web Crypto and Workers WebSockets. They implement a single outbound text
delivery with a fixed VM and chat. The offline [test peer](test/muse-peer.py)
and [setup helper](tools/muse_secret.py) use the original Python SDK. The
[SDK token terms](https://gadgets.muse.ai/sdk-terms) apply separately to use of
the service.
