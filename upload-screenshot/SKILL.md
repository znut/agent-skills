---
name: upload-screenshot
description: Upload a synthetic screenshot to R2 and embed it in the PR body when a change affects rendered UI. Use for single screenshots and before-and-after pairs on laptops and in cloud tasks.
---

# Upload a screenshot

Include a screenshot in the body of every PR that changes rendered UI. Follow
the target repo's capture rules and upload only images with synthetic data
because the bucket is public.

Run the script from the target repo's checkout. Set `skill_dir` to the
directory containing this skill.

```sh
bash "$skill_dir/upload-screenshot.sh" <pr-number> <image-file> [label]
bash "$skill_dir/upload-screenshot.sh" --pair <pr-number> <before-image> <after-image> [label-prefix]
```

Paste the printed Markdown into the PR body. Pair mode uploads both images
and rejects byte-identical inputs.

See the [agent-skills README](../README.md#upload-screenshot) for configuration
and dependencies.
