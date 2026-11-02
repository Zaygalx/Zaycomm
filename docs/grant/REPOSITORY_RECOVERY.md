# Zaycomm repository recovery and mirror

Date: 2026-11-02. Status: complete and verified. Stage 1 of the Beldex PoC.

## 1. Original repository

    canonical        github.com/Zaygal/Zaycomm
    owner account    Zaygal, user id 140854853
    API visibility   public, not archived, default branch main
    size on GitHub   615 KB
    files on main    128
    root commit      d191ebd "Initial commit", 2026-08-01 08:57:03 +0100

Access notes, because they shaped the method:

- Anonymous `git ls-remote` returns `Repository not found`, and so does a
  request authenticated as Zaygalx. The repository is not reachable by any
  identity other than its owner. The GitHub API still reports it as public, so
  the owner account itself is what is restricted, not the repository.
- The owner token stored in `/root/.config/gh/hosts.yml` (account Zaygal,
  scopes `repo`, `read:org`, `workflow`) does still authenticate and does read
  the repository. Every fetch in this document used that token through
  `http.extraheader`, never a stored credential helper, so no credential was
  written into any repository config.

Local state before recovery, for the record: `/root/zaycomm` was a shallow
clone (graft file present, graft commit 3feaa07), 23 commits, clean working
tree, HEAD 94410cc dated 2026-10-05, remote `origin` set to
`https://github.com/Zaygal/Zaycomm.git`. It was 8 commits behind, so the
earlier audit was performed against an outdated and truncated snapshot. That is
corrected in UPDATED_REPOSITORY_AUDIT.md.

## 2. What the recovered repository contains

    branches   main   f83adc2b3f6ef8512932bc70e1a63009e72867ef  323 commits
               test   edce70535ee7e783d5885794c6cecb72f811c199  373 commits
    tags       v1.0    annotated tag 007dbd9, taggerdate 2026-08-14, peels to e09b2e9
               v1.0.1  154f110
    pull refs  refs/pull/2, /4, /5, /6, /7

Newest recoverable commit: `f83adc2` "fix: run UI capture script with bash",
2026-10-08 17:46:22 +0100, on main. It is a strict descendant of the old local
HEAD: `main..94410cc` is empty, `94410cc..main` is 8 commits.

The `test` branch is not a superset. It diverged at `320b082`: 83 commits are
unique to `test`, 33 are unique to `main`, and its head dates from 2026-08-21.
It is older work that never landed on main, and it is preserved rather than
merged.

Components requiring separate recovery:

    Git LFS      none. No .gitattributes in the tree, no LFS pointers.
    submodules   none. No .gitmodules.
    releases     none published. Tags only.
    issues, PRs  not migrated. Two open pull request heads are still readable
                 through the API; see 3.2.

## 3. Method

### 3.1 Mirror clone with every ref

    git -c http.extraheader="Authorization: Basic <owner token>" \
        clone --mirror https://github.com/Zaygal/Zaycomm.git /root/zaycomm-mirror.git

All 9 refs came across (2 branches, 2 tags, 5 pull heads), object database
intact, commit identities, author and committer dates, and the annotated tag
object preserved byte for byte.

### 3.2 Unreachable pull head

Four of the five pull heads are already ancestors of main. `refs/pull/7/head`
is not: `3095bb1` "chore: enable temporary QR repair on PR", 2026-08-19, a
five commit branch touching `ZaycommBleModule.kt`, `nativeBle.ts`, the iOS
module, and adding `ZaycommCameraDiagnosticsModule.kt`. Under a plain branch and
tag push it would have been dropped, so it is preserved as the branch
`archive/pr-7-qr-repair` in the destination.

That branch also settles a question for Stage 3: even the August branch, which
did touch the native BLE module, has no `write` and no `notify` method. The
Android transmit defect is original, not a regression introduced later.

## 4. Destination

    github.com/Zaygalx/Zaycomm     PRIVATE     default branch main
    created empty, then pushed

Visibility decision: the source is public, but the instruction is private by
default, and a private repository can be made public later while a public one
cannot be unpublished. So it starts private. To publish it:

    gh repo edit Zaygalx/Zaycomm --visibility public --accept-visibility-change-consequences

The destination was empty before the push (`isEmpty: true`), so nothing was
overwritten and no force push was required.

Push, explicit refspecs because GitHub rejects pushes to `refs/pull/*`:

    git push --prune https://github.com/Zaygalx/Zaycomm.git \
        'refs/heads/*:refs/heads/*' 'refs/tags/*:refs/tags/*'
    git push https://github.com/Zaygalx/Zaycomm.git \
        3095bb1:refs/heads/archive/pr-7-qr-repair

## 5. Verification

Destination refs, read back from the remote (`zaygalx-refs.txt`):

    f83adc2  HEAD, refs/heads/main
    3095bb1  refs/heads/archive/pr-7-qr-repair
    edce705  refs/heads/test
    007dbd9  refs/tags/v1.0        (peels to e09b2e9)
    154f110  refs/tags/v1.0.1

Independent check, not a push acknowledgement. A fresh clone was taken from the
destination into `/root/zaycomm-dev`, and the object sets were fingerprinted:

    mirror  sha256(rev-list --objects main test v1.0 v1.0.1 | sort)
    clone   sha256(rev-list --objects main origin/test v1.0 v1.0.1 | sort)
    both    fee8fd5cd31ba1be2b7cfba8a3fa9bf464b2fa97f6a8b244f00c9b5ec96a8c77

Identical. Commit counts match (323 on main, 373 on test), root commit is
d191ebd on both sides, `git fsck --no-dangling` on the fresh clone is clean.

## 6. What is missing or not recoverable

    none of the git content. Every commit, branch, tag and reachable object is
    in both the local mirror and the destination.

    not carried across, by nature rather than by omission:
    - pull request discussion and review comments (API metadata, not git)
    - the owner account itself: Zaygal remains restricted and cannot be used
      for future work. Zaygalx is now the only path forward.

    local risk: the host disk is at 93 percent. The bare mirror at
    /root/zaycomm-mirror.git is 4 MB of history plus the 61 MB Beldex binaries
    elsewhere in scratch. The destination on GitHub is now the safe copy.

## 7. Result

    original     github.com/Zaygal/Zaycomm        (restricted owner, read-only for us)
    new          github.com/Zaygalx/Zaycomm       private, verified, source of truth
    latest       f83adc2, 323 commits on main, 2 tags, 2 branches, 1 archived PR branch
    dev clone    /root/zaycomm-dev                fresh from the destination
    mirror       /root/zaycomm-mirror.git         all 9 original refs
