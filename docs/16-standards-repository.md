# 16. Give your standards their own repository

**Audience:** security architects who own the rules, and project teams who build to them.

In this project the standards are a directory, `standards/`, so that everything needed to try them is in one place. An
organisation using `tenet` for real wants them in a repository of their own: security owns the rules there, and the
repository of each app or service names a released version of them in its design.

```
security-standards (security owns it)          orders-app (the team owns it)
  standards.yaml                                 architecture/design.tenet.yaml   names the tag
  controls/                        ◄──────       architecture/tenet.lock          records its commit
  patterns/                                      src/ ...
  tag v1, v2, ...
```

The steps below were run against a local bare repository standing in for the hosted one. A hosted repository and a
real access token have **(not tested)**.

## Create the standards repository

From the folder that holds your clone of this project (here `tenet`):

```sh
mkdir -p security-standards/controls security-standards/patterns
cp -r tenet/controls/{examples,schemas,url-map.json} security-standards/controls/
cp tenet/templates/starter/baseline.pattern.json security-standards/patterns/
cp tenet/standards/standards.yaml security-standards/
cd security-standards
sed -i.bak -e '/^#/d' -e 's#\.\./controls#controls#' -e 's#\.\./templates/starter/#patterns/#' standards.yaml
rm standards.yaml.bak
git init -b main && git add -A && git commit -m "First release of the standards" && git tag v1
```

Then create an empty repository on your Git host, and push `main` and the tag:

```sh
git remote add origin https://github.com/YOUR-ORG/security-standards.git
git push -u origin main v1
```

`standards.yaml` must sit at the root of the repository, and every path in it must stay inside the repository.

## Make it yours

| To | Edit |
|---|---|
| Say which parts need which control | `sets` in `standards.yaml`: rules of the form `{control, on}` or `{pattern}` |
| Change how a control is checked | its file in `controls/examples/`, within what its schema in `controls/schemas/` allows |
| Add a control of your own | a requirement schema in `controls/schemas/`, its address in `controls/url-map.json`, and an `examples/<id>.control.json` |

The repository holds rules only. The programs that run the checks come with `tenet`, so a standards release that uses a
newer check type needs projects to use a newer `tenet` too.

A control's `paths` describe a repository layout (`src/api/**/*.py`, for example). Set them to yours, or let a project
adapt them in its design, which shows as a warning.

Rules for the borders of a zoned design ([page 15](15-yaml-and-preview.md#environments-and-zones)) are asked for the
same way. A rule on `relationship: connects` judges every connection of every design that uses the set:

```yaml
sets:
  network:
    - {control: SEC-ZONE-01, on: {relationship: connects}}
    - {control: SEC-ZONE-02, on: {relationship: connects}}
    - {control: SEC-ZONE-03, on: {relationship: connects}}
    - {control: SEC-ZONE-04, on: {relationship: connects}}
```

A design without zones cannot be judged by them, so each is reported as not verified.

## Point a project at it

In the design in the app's repository:

```yaml
standards:
  source: https://github.com/YOUR-ORG/security-standards.git
  version: v1
  sets: [baseline, personal-data]
```

Run `tenet check` once. It fetches the tag, caches it and writes `tenet.lock` beside the design. **Commit `tenet.lock`.**

`tenet` fetches with your own Git, and never asks for a password, so Git must already be able to read the repository
(a credential helper such as `gh auth setup-git` for HTTPS, or a key in your SSH agent for a `git@...` source). The
editor support and the repository scan never fetch: run `tenet check` once before using them.

## In CI

Start from [`templates/starter/ci/tenet.yml`](../templates/starter/ci/tenet.yml). It runs with `--locked`, which fails if
the design's standards have no committed pin.

A workflow's own token cannot read another private repository. Make a token that can only **read the contents** of the
standards repository, keep it as a secret (here `STANDARDS_TOKEN`), and hand it to Git through the job's `env`:

```yaml
env:
  GIT_CONFIG_COUNT: 1
  GIT_CONFIG_KEY_0: url.https://x-access-token:${{ secrets.STANDARDS_TOKEN }}@github.com/YOUR-ORG/security-standards.git.insteadOf
  GIT_CONFIG_VALUE_0: https://github.com/YOUR-ORG/security-standards.git
```

The design and `tenet.lock` keep the plain address, and nothing is written to disk. The rewrite was tried with a local
repository, not with a token **(not tested)**. Pull requests from forks do not receive secrets, so their check fails.

## Release a change

1. Change the standards through a pull request, and tag the result `v2`. Never move a tag: projects refuse one that has
   moved.
2. Each project changes `version: v1` to `v2`, runs `tenet check`, fixes what the new rules find, and commits the design
   with the new `tenet.lock`. Nothing changes for a project until it does this.

## Who can weaken what

- **The standards repository:** require reviewed pull requests on `main` and protect its tags. On GitHub, branch
  protection for a private repository needs a paid plan; without it, anyone with write access can push.
- **Each project:** it can drop the `standards` line, choose fewer sets, name another source or add a waiver. All of
  that is in the design file and `tenet.lock`, so require a security reviewer for both (a CODEOWNERS entry, enforced by
  branch protection) and make the check required.
