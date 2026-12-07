from __future__ import annotations

import re
from pathlib import Path
from xml.sax.saxutils import escape

from docx import Document
from docx.enum.text import WD_LINE_SPACING
from docx.shared import Pt
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import ParagraphStyle
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer

# ChatGPT cover letters are usually one paragraph per line (single \n), not blank-line
# separated. Treat those like Word/GPT: blank line between body paragraphs, tighter
# closing ("Kind regards," + name).
_CLOSING_RE = re.compile(
    r"^(kind regards|best regards|warm regards|sincerely|respectfully|"
    r"yours truly|yours sincerely|thank you|thanks|best|regards)[,.]?\s*$",
    re.IGNORECASE,
)
_GREETING_RE = re.compile(r"^(dear|hello|hi|to whom)\b", re.IGNORECASE)


def normalize_cover_letter_text(text: str) -> str:
    t = (text or "").strip()
    if t.startswith("```"):
        t = re.sub(r"^```[a-zA-Z]*\n?", "", t)
        t = re.sub(r"\n?```$", "", t).strip()
    t = re.sub(r"\*\*(.*?)\*\*", r"\1", t)
    t = re.sub(r"__(.*?)__", r"\1", t)
    t = re.sub(r"^#+\s*", "", t, flags=re.MULTILINE)
    t = t.replace("\r\n", "\n").replace("\r", "\n")
    # Persist with blank lines between letter blocks so .txt / re-renders match Word/GPT.
    blocks = _cover_blocks(t)
    return "\n\n".join(blocks).strip()


def _is_closing_line(line: str) -> bool:
    return bool(_CLOSING_RE.match(line.strip()))


def _is_greeting_line(line: str) -> bool:
    return bool(_GREETING_RE.match(line.strip()))


def _cover_blocks(text: str) -> list[str]:
    """Split letter into visual blocks (greeting, body paras, closing, name).

    Blank lines always separate blocks. When ChatGPT uses only single newlines
    (one long paragraph per line), each non-empty line is its own block — except
    soft-wrapped mid-sentence lines, which are joined with a space.
    """
    raw_lines = [ln.rstrip() for ln in (text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")]
    has_blank = any(not ln.strip() for ln in raw_lines)

    if has_blank:
        blocks: list[str] = []
        buf: list[str] = []
        for line in raw_lines:
            if not line.strip():
                if buf:
                    blocks.append(" ".join(buf))
                    buf = []
                continue
            buf.append(line.strip())
        if buf:
            blocks.append(" ".join(buf))
        return blocks or [""]

    # Single-newline GPT style: one logical paragraph per line, with soft-wrap merge.
    blocks = []
    buf = ""
    for line in raw_lines:
        s = line.strip()
        if not s:
            continue
        if not buf:
            buf = s
            continue
        # Soft wrap: previous did not end a sentence and next continues mid-thought.
        prev_ends = bool(re.search(r'[.!?…"\']\s*$', buf))
        next_continues = s[:1].islower() or s.startswith(("and ", "or ", "but ", "which ", "that "))
        if not prev_ends and next_continues and not _is_closing_line(s) and not _is_greeting_line(s):
            buf = f"{buf} {s}"
            continue
        blocks.append(buf)
        buf = s
    if buf:
        blocks.append(buf)
    return blocks or [""]


def _cover_paragraphs(text: str) -> list[str]:
    """Backward-compatible name used by PDF builder."""
    return _cover_blocks(text)


def _block_gap_after(block: str, next_block: str | None) -> str:
    """Return 'body' (full blank-line gap) or 'tight' (closing → name)."""
    if next_block is None:
        return "body"
    if _is_closing_line(block) and not _is_closing_line(next_block) and len(next_block) < 80:
        return "tight"
    return "body"


def build_plain_docx(text: str, out_path: Path) -> None:
    doc = Document()
    normal = doc.styles["Normal"]
    normal.font.name = "Calibri"
    normal.font.size = Pt(11)
    normal.font.bold = False
    # ~Word default body leading; space_after gives the blank-line look between paras.
    pf = normal.paragraph_format
    pf.line_spacing_rule = WD_LINE_SPACING.MULTIPLE
    pf.line_spacing = 1.15
    pf.space_before = Pt(0)
    pf.space_after = Pt(12)

    blocks = _cover_blocks(text)
    for i, block in enumerate(blocks):
        p = doc.add_paragraph(block)
        p.style = "Normal"
        nxt = blocks[i + 1] if i + 1 < len(blocks) else None
        gap = _block_gap_after(block, nxt)
        p.paragraph_format.space_before = Pt(0)
        p.paragraph_format.space_after = Pt(4) if gap == "tight" else Pt(12)
        p.paragraph_format.line_spacing = 1.15
        for run in p.runs:
            run.bold = False
            run.italic = False
            run.font.name = "Calibri"
            run.font.size = Pt(11)
    doc.save(str(out_path))


def build_plain_pdf(text: str, out_path: Path) -> None:
    # Paragraph + Spacer so wrapped lines and between-paragraph gaps match Word/GPT,
    # not one jammed wall of text (single-\n letters used to collapse into one block).
    doc = SimpleDocTemplate(
        str(out_path),
        pagesize=letter,
        leftMargin=72,
        rightMargin=72,
        topMargin=72,
        bottomMargin=72,
    )
    style = ParagraphStyle(
        "PlainCover",
        fontName="Helvetica",
        fontSize=11,
        leading=16,  # ~1.15–1.45 line spacing feel
        spaceBefore=0,
        spaceAfter=0,
    )
    story = []
    paras = _cover_paragraphs(text)
    for i, para in enumerate(paras):
        story.append(Paragraph(escape(para), style))
        nxt = paras[i + 1] if i + 1 < len(paras) else None
        if nxt is None:
            continue
        gap = _block_gap_after(para, nxt)
        # ~12pt blank line between body paras; small gap between closing and name.
        story.append(Spacer(1, 6 if gap == "tight" else 14))
    doc.build(story)
