---
name: upload-screenshot
description: Upload a synthetic screenshot to R2 and embed it in the PR body when a change affects rendered UI. Use for single screenshots and before-and-after pairs on laptops and in cloud tasks.
---

# Upload a screenshot

Include a screenshot in the body of every PR that changes rendered UI. Follow
the target repo's capture rules and upload only images with synthetic data
because the bucket is public.

Upload from the target repo's checkout before opening the PR. Set `skill_dir`
to the directory containing this skill and pass your branch name.

```sh
bash "$skill_dir/upload-screenshot.sh" "$(git symbolic-ref HEAD)" screenshot.png
```

Paste the printed Markdown into the PR body, then open the PR. Run the script
without arguments for usage, including before-and-after pairs and uploads for
an existing PR.

See the [agent-skills README](../README.md#upload-screenshot) for configuration
and dependencies.
