# Update Docs Task

Refresh the PN532 knowledge base from the source documentation.

## Documentation Sources

All documentation comes from the private sibling operations repo (`../machine-auth-operations/docs/proprietary/`):

- **PN532 User Manual**: `../machine-auth-operations/docs/proprietary/Pn532um.pdf`
- **PN532 C1 Datasheet**: `../machine-auth-operations/docs/proprietary/PN532_C1_ds_2017.pdf`
- **Application Note**: `../machine-auth-operations/docs/proprietary/AN10682_How to use PN533.pdf`

## Process

### 1. Verify Source PDFs Exist

Check that the PDFs are present in `../machine-auth-operations/docs/proprietary/`. If the sibling operations repo is not checked out or up to date, tell the user and stop.

Read only the needed page ranges on demand (in Claude Code: `Read(..., pages: "X-Y")`; in Antigravity: `pdftotext -f <start> -l <end>` or `pdftoppm -png -r 150 -f <p> -l <p>` to `/tmp/` for diagrams).

### 2. Review Key Pages

Read and analyze:
- Command reference pages (commands table)
- Frame format specification
- Interface-specific requirements (HSU, I2C, SPI)
- Error codes and handling
- Timing specifications

### 3. Update Overview

Check if `.claude/agents/pn532-expert/knowledge/overview.md` needs updates:
- Are all commands documented?
- Are frame formats accurate?
- Are interface details current?

### 4. Note Findings

Document:
- Any corrections needed in knowledge base
- Commands or features not well documented
- Recommendations for better coverage

## Output Format

Report:
- Source PDFs status: [Available/Missing] for each document
- Key sections reviewed
- Updates made or recommended
- Gaps in current knowledge base
- Suggestions for improvement
