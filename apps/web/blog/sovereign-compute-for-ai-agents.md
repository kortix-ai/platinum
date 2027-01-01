---
title: "Platinum: sovereign building blocks for AI infrastructure"
description: "Why we are building Platinum: a self-hostable platform of building blocks for everything a company needs to run its AI agents and their workloads, in your cloud or ours."
date: 2026-12-14
author: Platinum team
tags: [vision, sovereignty, self-hosting]
listed: true
---

Every company will soon run more agents than it has people. Each of those agents needs a computer to work on, files that outlive the task, a browser, a CI pipeline that keeps up with the code it pushes, and models to think with. Today that means five vendors stacked on a hyperscaler, and your agents' code and data living in other companies' clouds.

We think that is the wrong shape. The infrastructure your agents run on should be yours.

## The vision

Platinum's goal is to be the sovereign compute provider for AI: a self-hostable platform of building blocks for running AI-agent infrastructure. Everything a company needs to manage its agents and their workloads, on machines it controls.

Sovereign means three things to us:

- **You can own all of it.** The control plane, the host agents and the clients are in [one repository](https://github.com/kortix-ai/platinum). Run it in your datacenter, on rented bare metal, or in the region your compliance rules require.
- **No one sits between you and your compute.** There is no hyperscaler underneath, and no other company's cloud in the request path. Postgres is the queue; a Linux machine with KVM is capacity.
- **You can leave, in either direction.** The same platform runs as a hosted cloud at [platinum.dev](https://www.platinum.dev). Start there, and move onto your own machines when you want to, or the other way round.

## Building blocks, not a framework

We do not tell you how to build your agent. We give it the primitives it needs, each one in its own hardware-isolated micro-VM, behind one API and one bill:

- **[Sandboxes](/docs/sandboxes):** a computer per agent, running in under a second. Stop it, resume it with its memory kept, or fork it into a hundred copies.
- **[Volumes](/docs/volumes):** a shared drive for your agents. Files outlive the sandbox, every change is a commit, and each volume is also an S3 bucket.
- **[Browsers](/docs/browsers):** real Chromium that stays signed in between runs, driven over CDP.
- **[CI Runners](/docs/runners):** CI rebuilt for agents that push all day. A fresh sandbox per GitHub Actions job, billed by the second.
- **[AI Gateway](/docs/inference):** open models behind one OpenAI-compatible API, billed from the same credits.

Use one, or all of them together. They share the same isolation, scheduling, storage and billing, so they compose without glue.

## Why we built it

We built Platinum while building [Kortix](https://kortix.com). We ran more than three million sandboxes on incumbent providers, hit their cost ceiling, and rebuilt the infrastructure we needed. It runs Kortix in production today. Platinum is that infrastructure, productized, so the price is a third under the others and the code is yours to run.

## What comes next

The building blocks above are available now. Next is the rest of the stack a company needs to own its AI:

- **Node management:** add any machine, CPU or GPU, as a compute node and manage the whole fleet from the control plane.
- **Managed GPU:** GPU sandboxes, scheduled next to everything else.
- **Inference:** serve open models on your own GPUs, behind the AI Gateway, and split traffic between your GPUs and API providers.
- **Managed PI Cloud:** hosted coding agents for every organization, their sessions and files on volumes you own.

## Start

Copy the prompt on [platinum.dev](https://www.platinum.dev) into your coding agent, or read the [docs](/docs). To run it yourself, start with [self-hosting](/docs/self-hosting). And if you want this to exist, [star the repository](https://github.com/kortix-ai/platinum).
