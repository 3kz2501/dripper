# Security Policy

Dripper handles Nostr secret keys (encrypted with NIP-49 and stored in the browser), so
security reports are very welcome.

## Reporting a vulnerability

Please **do not open a public issue** for security problems.
Use GitHub's private vulnerability reporting instead:
**Security** tab of this repository → **Report a vulnerability**.

Include, if you can:

- what an attacker can do (for example: read a secret key, sign an event, leak the viewer's IP address)
- steps to reproduce, or a minimal proof of concept
- the browser and Dripper version (commit) you tested

You will get a reply as soon as possible. Once a fix is released, the report can be
disclosed publicly, with credit if you want it.

## Scope

In scope: the code in this repository and the site built from it (`dist/`).

Out of scope: vulnerabilities in third-party relays, NIP-07 browser extensions, or
upstream libraries (please report those upstream; a note here is still appreciated
if Dripper is affected).

---

## 脆弱性の報告(日本語)

セキュリティの問題は、**公開の Issue には書かず**、このリポジトリの **Security** タブ →
**Report a vulnerability**(GitHub の非公開の脆弱性報告)から送ってください。
攻撃者に何ができるか、再現の手順、試したブラウザと Dripper の版(コミット)を書いてもらえると助かります。
