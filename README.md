# WordPress Props - GitHub Action
> A GitHub Action with the goal of ensuring everyone receives the credit they deserve with easily parsable, WordPress.org style attribution. 

## Overview

This GitHub Action Helps with collecting contributors associated with a pull request by commenting with a formatted list of contributors.

Contributors are collected from the pull request's commits, including people credited in `Co-authored-by` trailers, its reviews and comments, the issues it closes and their comments, and the reporters of up to 10 WordPress.org Trac tickets linked in its description. Bots and coding agents are left out.

For a full breakdown of the WordPress project's Props best practices, please consult the [Making WordPress Core Handbook](https://make.wordpress.org/core/handbook/best-practices/contributor-attribution-props/).

## Configuration

### Required configurations

| Key     | Default         | Description                                                                                                                                                             |
|---------|-----------------|---------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `token` | `$GITHUB_TOKEN` | GitHub token with permission to comment on the pull request. When `post-comment` is `false`, only `pull-requests: read` is required, plus `issues: read` on a private repository. |

### Optional configurations

| Key            | Default | Description                                                                                                                            |
|----------------|---------|------------------------------------------------------------------------------------------------------------------------------------------|
| `format`       | `git`   | The style of contributor lists to include. Accepted values are `svn`, `git`, or `all`, or any combination of those separated by commas. |
| `post-comment` | `true`  | Whether to post the props in a comment. When `false`, the generated message is only returned through the `comment-body` output.        |
| `include-intro` | `true` | Whether `comment-body` starts with the intro paragraph. Only applies when `post-comment` is `false`; a posted comment always keeps it. |
| `fail-on-error` | `false` | Whether to fail the workflow run when the comment cannot be posted. Leave it off for workflows that run on `pull_request` and accept pull requests from forks, since their token is read-only there. |

## Outputs

| Key            | Description                                                                                        |
|----------------|------------------------------------------------------------------------------------------------------|
| `comment-body` | The fully rendered props message in the `format` specified. Empty when no contributors were found. |
| `contributors` | The contributors as a JSON array, in the order they are credited. Each entry has a `github` username, an `email` for contributors without a GitHub account, and a `wporg` username, each `null` when unknown. The `email` is the address from a commit, or the `<username>@git.wordpress.org` address generated for a WordPress.org user added with `@propsbot add`. An empty array when no contributors were found. |

## Permissions

The calling workflow must grant the following permissions to `GITHUB_TOKEN`:

### Public repos

```yaml
permissions:
  pull-requests: write # Needed to post the props comment to the PR.
```

### Private repos

```yaml
permissions:
  pull-requests: write # Needed to post the props comment to the PR.
  issues: read         # Needed to read comments on issues linked to the PR.
```

### Collecting props without a PR comment

When `post-comment` is set to `false`, the action will not post a comment to the pull request and only returns the generated message through the `comment-body` output.

Set `include-intro` to `false` to drop the intro paragraph when your workflow posts the message itself and explains it in its own words.

Because no comments are posted, the `pull-requests` permission can be downgraded from `write` to `read`.

```yaml
permissions:
  pull-requests: read # Needed to read the PR's commits, reviews, and comments.
  issues: read        # Private repos only. Needed to read comments on issues linked to the PR.
```

## Commands

Anyone with write access to the repository can adjust the props by commenting on the pull request:

| Command                        | Description                                                                                          |
|--------------------------------|------------------------------------------------------------------------------------------------------|
| `@propsbot add <username>`     | Gives props to a GitHub or WordPress.org user who would not have been picked up from the PR activity. |
| `@propsbot remove <username>`  | Leaves a GitHub or WordPress.org user out of the props, even if they interacted with the PR.         |

`@propsbot add <username>` looks for a GitHub account first. When there is none by that name, the username is taken as a WordPress.org username, and added if that account exists. A WordPress.org username is the one in the address of the profile, `profiles.wordpress.org/<username>/`.

`@propsbot remove <username>` leaves out both the GitHub user and the WordPress.org user of that name. WordPress.org users are contributors listed without a GitHub account: those added by their WordPress.org username, co-authors from a `Co-authored-by: <name> <username@git.wordpress.org>` trailer that GitHub couldn't match to an account, and reporters of linked Trac tickets.

When a username belongs to different people on GitHub and WordPress.org, `<username>@git.wordpress.org` stands for the WordPress.org user only, in both commands. For example, `@propsbot remove paul` followed by `@propsbot add paul@git.wordpress.org` leaves out the GitHub user and gives props to the WordPress.org user. The order matters, since the most recent command wins.

Anyone can comment `@propsbot refresh` to refresh the props list, as an alternative to adding the `props-bot` label.

Each command must be on a line of its own, and a comment can contain several of them. Commands in code blocks are ignored. When there are several commands for the same user, the most recent one wins, so a removal can be undone with `@propsbot add <username>`.

Comments that consist only of commands do not earn their author props.

The commands are read from the comments on the pull request itself every time the action runs. To change an earlier command, post a new one. Edited or deleted commands take effect the next time the action runs.

## Example Workflow File

To get started, copy and commit the [`example-props-bot.yml` file](https://github.com/WordPress/props-bot-action/blob/trunk/example-props-bot.yml) into the `.github/workflows` directory of your project's repository.

The example file is generously documented so it can be implemented and adjusted to suit the needs of your project.

If you need help implementing, you [can fill out a request for help](https://github.com/WordPress/props-bot-action/issues/new?assignees=desrosj&labels=%5BType%5D+Help+Request&projects=&template=3-request-to-help-implement.yml).
