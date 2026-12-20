// Only invoked by document-processing inside the OS sandbox AFTER a successful
// malware scan. Never invoke this entrypoint directly on downloaded documents.
import {readFile} from 'node:fs/promises';
import {parse} from 'kordoc';

try {
  const bytes = await readFile('input.bin');
  if (bytes.length > 10 * 1024 * 1024) throw Error();
  const parsed = await parse(bytes, {
    ocr: false, formulaOcr: false, inlineImages: false,
    removeHeaderFooter: false, dedupeRunningHeaders: false,
    keepTrailingEmptyCols: true, keepEmptyParagraphs: true
  });
  if (!parsed.success || !['hwpx','hwp','pdf'].includes(parsed.fileType)) throw Error();
  const segments = []; let chars = 0;
  const add = (text, blockPath, pageNumber) => {
    if (typeof text !== 'string' || !text.trim()) return;
    chars += text.length;
    if (chars > 2 * 1024 * 1024 || segments.length >= 20000) throw Error();
    segments.push({text, blockPath, pageNumber: Number.isSafeInteger(pageNumber) && pageNumber > 0 ? pageNumber : null});
  };
  const walk = (blocks, parent = 'blocks', inheritedPage = null, depth = 0) => {
    if (depth > 12 || !Array.isArray(blocks) || blocks.length > 20000) throw Error();
    blocks.forEach((b, i) => {
      const p = `${parent}.${i}`, page = b.pageNumber ?? inheritedPage;
      add(b.text, `${p}.text`, page);
      if (b.table) {
        add(b.table.caption, `${p}.table.caption`, page);
        for (const [r,row] of b.table.cells.entries()) for (const [c,cell] of row.entries()) {
          const cellPath = `${p}.table.cells.${r}.${c}`;
          if (cell.blocks) walk(cell.blocks, `${cellPath}.blocks`, page, depth + 1);
          else add(cell.text, `${cellPath}.text`, page);
        }
      }
      if (b.children) walk(b.children, `${p}.children`, page, depth + 1);
    });
  };
  walk(parsed.blocks);
  const pageMode = parsed.fileType === 'pdf' ? 'page' : parsed.metadata?.pageMode === 'layout' ? 'page' : 'section';
  process.stdout.write(JSON.stringify({schemaVersion:1, parser:'kordoc@4.13.1', format:parsed.fileType,
    pageMode, pageCount:parsed.pageCount ?? null, segments,
    warningCount:parsed.warnings?.length ?? 0, needsOcr:parsed.qualitySummary?.needsOcr === true || parsed.isImageBased === true}));
} catch { process.stderr.write('EXTRACTION_FAILED'); process.exitCode = 2; }
