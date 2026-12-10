# Update Docs Task

Refresh the NTAG 424 DNA knowledge base from the source documentation.

## Documentation Sources

All documentation comes from the private sibling operations repo (`../machine-auth-operations/docs/proprietary/`):

- **Main datasheet**: `../machine-auth-operations/docs/proprietary/NT4H2421Gx (NTAG 424).pdf`
- **SUN/SDM application note**: `../machine-auth-operations/docs/proprietary/AN12196_NTAG 424 DNA and NTAG 424 DNA TagTamper features and hints.pdf`
- **Key diversification application note**: `../machine-auth-operations/docs/proprietary/AN10922_Symmetric key diversifications.pdf`

## Process

### 1. Verify Source PDFs Exist

Check that the PDFs are present in `../machine-auth-operations/docs/proprietary/`. If the sibling operations repo is not checked out or up to date, tell the user and stop.

Read only the needed page ranges on demand (in Claude Code: `Read(..., pages: "X-Y")`; in Antigravity: `pdftotext -f <start> -l <end>` or `pdftoppm -png -r 150 -f <p> -l <p>` to `/tmp/` for diagrams).

### 2. Review Key Sections

From the datasheet:
- Command reference (all APDUs)
- Authentication flow details
- File access conditions
- Error codes

From AN12196:
- SUN/SDM configuration
- CMAC calculation examples
- Backend verification flow
- Security best practices

### 3. Update Overview

Check if `.claude/agents/ntag424-expert/knowledge/overview.md` needs updates:
- Are all commands documented?
- Is authentication flow accurate?
- Are SUN/SDM details current?
- Are security recommendations complete?

### 4. Note Findings

Document:
- Any corrections needed in knowledge base
- Commands or features not well documented
- Security considerations that need emphasis

## Output Format

Report:
- Source PDFs status: [Available/Missing] for each document
- Key sections reviewed
- Updates made or recommended
- Gaps in current knowledge base
- Security-related updates needed
