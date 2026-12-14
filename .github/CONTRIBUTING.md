# Contributing

We'd love your help making `connect-es` better!

Before you open a pull request, [open an issue][open-issue] or find an existing
one, and wait until a maintainer has replied that a pull request is welcome.
That reply means we agree the problem is real and worth solving. If your change
adds or changes exported APIs, please agree on the API in the issue as well. We
may close pull requests from outside contributors without such an issue.

If you found a security problem, don't open an issue or a pull request: please
[report it privately][security].

In your issue, pull request, and any other communications, please remember to
treat your fellow contributors with respect!

When you open an issue or a pull request, we'll ask how you use connect-es.
Knowing how the library is used helps us weigh a change, so tell us a little
about your project, or how you came across the problem if you don't use it.

Note that for a contribution to be accepted, you must sign off on all commits
in order to affirm that they comply with the [Developer Certificate of Origin][dco].
Make sure to configure `git` with the same name and E-Mail as your GitHub account,
and run `git commit` with the `-s` flag to sign. If necessary, a bot will remind
you to sign your commits when you open your pull request, and provide helpful tips.

## AI Policy

As a project, we welcome AI as a tool! Contributors are free to use the AI tools
that work best for them, but:

- If you used AI tools, say so in the pull request or issue description, in your
  own words.
- You are accountable for the change you submit, however it was produced.
- You must be able to explain the change and write your own review replies.

## Setup

[Fork][fork], then clone the repository:

```bash
git clone git@github.com:your_github_username/connect-es.git
cd connect-es
git remote add upstream https://github.com/connectrpc/connect-es.git
git fetch upstream
```

Install dependencies (you'll need Node.js in the version specified in `.nvmrc`,
and `npm` in the version specified in `package.json`):

```bash
npm ci
```

Make sure that everything builds and passes:

```bash
npm run all
```

## Making Changes

Start by creating a new branch for your changes:

```bash
git checkout main
git fetch upstream
git rebase upstream/main
git checkout -b cool_new_feature
```

Make your changes, then run `npm run all` again and commit any files it changes.
When you're satisfied with your changes, push them to your fork.

```bash
git commit -a
git push origin cool_new_feature
```

Then use the GitHub UI to open a pull request, and link the issue it is for.

At this point, you're waiting on us to review your changes. We _try_ to respond
to issues and pull requests within a few business days, and we may suggest some
improvements or alternatives. Once your changes are approved, one of the
project maintainers will merge them.

We're much more likely to approve your changes if you:

- Describe clearly what you're changing, why, and how you verified the change.
- Add tests for new functionality.
- Write a [good commit message][commit-message].
- Maintain backward compatibility.

[fork]: https://github.com/connectrpc/connect-es/fork
[open-issue]: https://github.com/connectrpc/connect-es/issues/new
[security]: https://connectrpc.com/docs/governance/security
[dco]: https://developercertificate.org
[commit-message]: http://tbaggery.com/2008/04/19/a-note-about-git-commit-messages.html
