# foenxyz wallet

The wallet for foenxyz, the phoenix game on foen.xyz. It runs on wallet.foen.xyz.

It holds your eggs, your phoenixes and your BSV. Your keys are made in your browser and stay on your
device: no server ever holds them.

It is a copy of Phar Lap 2, sun-dive's browser wallet.

## Check it yourself

This repository is public so that anyone can check the code the wallet runs.

- The page runs these files as they are. There is no build step.
- `index.html` names every file the page loads with its SHA-384 hash, and the browser refuses any file
  that does not match. So the hash of `index.html` stands for the whole app.
- To check the live wallet, compare the `index.html` it serves with the one here.
- The code that ships carries no notes. Each file's notes are in `notes/<its path>.md`.

```
npm ci                                   the tools the checks use
node tools/integrity.mjs --check         check that index.html names every file with its hash
```

## Licence

Business Source License 1.1, becoming the Apache License 2.0 on 2030-09-09. The full text is in
`LICENSE`.

You may read the code, change it and use it. The one thing you may not do is offer a competing wallet,
minting or token-issuance product built on it. Personal, educational, research and evaluation use is
always allowed.

Third-party code and its licences are listed in `NOTICE`.

© 2026 sun-dive
