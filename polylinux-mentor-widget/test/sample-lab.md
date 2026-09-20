---
title: "Mock Lab: Text Search Practice"
short_title: "TextSearch"
panel_title: "Learning Path"
form_url: ""
---

# Mock Lab: Text Search Practice

Practice locating and filtering text across files using grep, sort, and uniq.

## Command reference

| Command | Use |
|---|---|
| `grep PATTERN FILE` | Search for a pattern in a file |
| `sort FILE` | Sort lines |
| `uniq` | Remove adjacent duplicate lines |
| `wc -l` | Count lines |

## Instructions: Find matching lines

Run these commands:

```bash
grep "error" logfile.txt
grep -c "error" logfile.txt
```

## Progressive hints

### Task 1

Try piping the output of `grep` into `wc -l` to count matches.

### Task 2

Remember that `sort` must run before `uniq` for duplicates to be adjacent.
