# Test run tracker

Shows test runs in VS Code: the status bar at the bottom, and "Test runs" in the Explorer. A window shows only the runs started in the folder it has open, or below it.

## Install

Needs Node 18+, Python 3 and VS Code. Clone into `test-run-tracker` in your home folder (or set `testRunTracker.folder` in VS Code), then:

    python pack.py
    code --install-extension test-run-tracker.vsix

## Use

Works with PHPUnit 10. Start tests with the script, from the project folder:

    node "<this folder>/track.js" -- php vendor/bin/phpunit --filter SomeTest

`--label "text"` before the `--` gives the run a name. Runs started any other way are not shown. Do not start two runs on the same test database.

| File | Holds |
|---|---|
| `failures-history.md` | every test that ever failed: since when, how often, when it passed again |
| `runs/<time>/failures.md` | all failures of one run, new ones first |
| `runs/<time>/output.txt` | everything the run printed |
| `baselines/<project folder>.txt` | tests that already fail on the untouched code; they count as known, all others as new |

After a change to `extension/` or `store.js`: `python pack.py`, then `code --install-extension test-run-tracker.vsix --force` and reload the window.
