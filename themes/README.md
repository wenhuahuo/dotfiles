# Themes

Put custom Pi theme JSON files (`.json`) in this directory. Pi's package discovery loads every `themes/*.json` automatically when this repo is installed as a package.

After adding or updating a theme on any device:

1. Commit and push this repository.
2. On other devices, run `pi update git:github.com/wenhuahuo/dotfiles` (or `/reload` if Pi re-reads local paths).
3. Select the theme in Pi with `/theme` or via the `"theme"` field in `~/.pi/agent/settings.json`.

See the official theme docs: <https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/themes.md>
