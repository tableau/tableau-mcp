**IMPORTANT: Please do not create a Pull Request without creating an issue first.**

_Any change needs to be discussed before proceeding. Failure to do so may result in the rejection of
the pull request._

# Pull Request Template

<!-- Thank you for your contribution! Please fill out the following template to help us review your pull
request! -->

<!-- TITLE: start with the work item (`@W-<digits>`), or `docs:` for a docs-only PR, then the
`type(scope):` prefix, then say plainly what the change does. Skip jargon, slogans, and version
numbers. Good: "@W-1234567 fix(remove-field): refetch the worksheet before removing a field". Write
your own, don't reuse it. -->

## Decision

<!-- In one or two plain sentences, say what the reviewer is being asked to accept, and whether other
code should follow it from now on or it only applies here. Write it the way you would say it to a
teammate. For example: "From now on, every tool that edits a worksheet re-reads it first." or "This
only changes how bind-template handles a workbook with no data." Write your own, don't reuse these. -->

## Description

<!-- Please include a summary of the change. -->

## Motivation and Context

<!-- Why is this change required? What problem does it solve? -->

## Type of Change

- [ ] Bug fix
- [ ] New feature
- [ ] Breaking change
- [ ] Documentation update
- [ ] Other (please describe):

## Version Bump

Versions are bumped automatically. A change to Desktop code bumps only the Desktop version, a change
to Web code bumps only the Web version, and anything else bumps both. Select the bump each package
needs (defaults to Patch if none selected):

### Web

- [ ] Patch
- [ ] Minor
- [ ] Major

### Desktop

- [ ] Patch
- [ ] Minor
- [ ] Major

## How Has This Been Tested?

<!-- Please describe the tests that you performed to verify your changes. -->

## Related Issues

<!-- List any related issues, pull requests, or discussions. -->

## Checklist

- [ ] I have made any necessary changes to the documentation
- [ ] I have added tests that prove my fix is effective or that my feature works
- [ ] New and existing unit tests pass locally with my changes
- [ ] I have documented any breaking changes in the PR description. For example, renaming a config
      environment variable or changing its default value.
- [ ] This PR adds or changes OAuth scopes. If checked, list the new scopes in the release notes and
      notify connector owners who maintain static scope lists before release.

## Contributor Agreement

By submitting this pull request, I confirm that:

- [ ] I have read the [CONTRIBUTING guidelines](../../CONTRIBUTING.md) for this project and followed
      its Contribution Checklist.
