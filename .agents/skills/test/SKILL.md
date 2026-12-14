---
name: test
description: "Verify storage backward compatibility, check agent behavior on a QA device, and plan opt-in controlled benchmarks for task completion, latency and cost."
---

# Test

Storage backward compatibility is the maintained test suite. Repository checks belong
to `build`; exploratory UI verification belongs to Gym.

## Backward compatibility

For persisted-storage changes, follow [storage compatibility](references/storage-compatibility.md)
and the canonical [storage map](references/storage.md). `bun run compat verify` replays the
[release corpus](compatibility/README.md) through the current macOS build; record each new
App Store release with `bun run compat record --tag ios-vX.Y.Z`.

## Targeted agent verification

Drive a `--temporary` conversation with [Ox CLI](../ox-cli/SKILL.md) against an explicit
reserved QA device and a disposable Profile. Use Mock for deterministic Profile checks;
real inference requires explicit authorization and a bounded run. Stage only synthetic
data, for example seed `notes.txt` with `vm call ox.fs.write` and ask for its contents.
Require a completed turn, the expected answer, and a successful `AgentCall.end`
for the expected function scoped to that turn. A CLI run exercises the real Profile; it does not
inject tool responses or score a baseline. Use controlled fixture services for
scripted responses, never real inboxes or accounts as stand-ins.

## Benchmarking

Use [benchmarking](references/benchmarking.md) for controlled completion-rate, latency
and cost comparisons. It provides a counterbalanced plan generator and evidence-based
reporter; experiment-specific device execution reuses existing infrastructure. This
is not a correctness suite, a default CI gate, or authorization to spend on real
providers.

## Run and report

Add persistent cases only when explicitly requested and only within the storage
compatibility suite. Preserve credentials, approval policies and personal data.
Require confirmation for destructive replay. Build affected native targets before
native verification.

Report commands, component/build identities, results, coverage limits and private
evidence paths. Distinguish pass, fail and blocked. Never publish as a test or imply
credential-free CI exercises live models, authentication, native UI or storage upgrades.
