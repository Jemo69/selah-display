/**
 * Corpus for the in-app splitter benchmark.
 *
 * The CLI reads XML from disk. The app has something better: the translations
 * the volunteer actually imported. Benchmarking those means the numbers are
 * about the Bible on this machine, not a sample of someone else's.
 *
 * A small built-in KJV sample keeps the benchmark usable before any import, so
 * the button never dead-ends on a fresh install.
 */

/** Pull plain verse text out of a stored translation object. */
export function versesFromBible(bible) {
  const rows = [];
  if (!bible || !Array.isArray(bible.books)) return rows;
  for (const book of bible.books) {
    if (!Array.isArray(book?.chapters)) continue;
    for (const chapter of book.chapters) {
      if (!Array.isArray(chapter?.verses)) continue;
      for (const verse of chapter.verses) {
        // Gateway JSON can carry inline markup (red-letter spans). The CLI
        // measures plain text, so strip tags here too or the same verse would
        // measure differently in the app and split mid-tag.
        const text = String(verse?.text || '')
          .replace(/<[^>]*>/g, ' ')
          .replace(/&nbsp;/gi, ' ')
          .replace(/&amp;/gi, '&')
          .replace(/&quot;/gi, '"')
          .replace(/&apos;/gi, "'")
          .replace(/&lt;/gi, '<')
          .replace(/&gt;/gi, '>')
          .replace(/\s+/g, ' ')
          .trim();
        // Keep any script: a non-Latin translation can still be measured
        // (the reader model is English-tuned, which the UI states). Only
        // drop rows with no letters at all.
        if (!text || !/[^\s\d\p{P}\p{S}]/u.test(text)) continue;
        rows.push({
          text,
          reference: `${book.name || book.number} ${chapter.number}:${verse.number}`,
        });
      }
    }
  }
  return rows;
}

/**
 * Built-in public-domain sample. Verses are chosen to exercise long clauses,
 * quoted speech, translator brackets and names that must not be split — the
 * paths the reader model grades.
 */
export const DEMO_VERSES = [
  { reference: 'Genesis 1:1', text: 'In the beginning God created the heaven and the earth.' },
  { reference: 'Genesis 1:2', text: 'And the earth was without form, and void; and darkness was upon the face of the deep. And the Spirit of God moved upon the face of the waters.' },
  { reference: 'John 3:16', text: 'For God so loved the world, that he gave his only begotten Son, that whosoever believeth in him should not perish, but have everlasting life.' },
  { reference: 'John 3:17', text: 'For God sent not his Son into the world to condemn the world; but that the world through him might be saved.' },
  { reference: 'Ephesians 3:20', text: 'Now unto him that is able to do exceeding abundantly above all that we ask or think, according to the power that worketh in us,' },
  { reference: 'Ephesians 3:21', text: 'unto him be glory in the church by Christ Jesus throughout all ages, world without end. Amen.' },
  { reference: 'Psalm 23:1', text: 'The LORD is my shepherd; I shall not want.' },
  { reference: 'Psalm 23:4', text: 'Yea, though I walk through the valley of the shadow of death, I will fear no evil: for thou art with me; thy rod and thy staff they comfort me.' },
  { reference: 'Romans 8:38', text: 'For I am persuaded, that neither death, nor life, nor angels, nor principalities, nor powers, nor things present, nor things to come,' },
  { reference: 'Romans 8:39', text: 'Nor height, nor depth, nor any other creature, shall be able to separate us from the love of God, which is in Christ Jesus our Lord.' },
  { reference: 'Isaiah 40:31', text: 'But they that wait upon the LORD shall renew their strength; they shall mount up with wings as eagles; they shall run, and not be weary; and they shall walk, and not faint.' },
  { reference: 'Matthew 5:3', text: 'Blessed are the poor in spirit: for theirs is the kingdom of heaven.' },
  { reference: 'Philippians 4:13', text: 'I can do all things through Christ which strengtheneth me.' },
  { reference: 'Hebrews 11:1', text: 'Now faith is the substance of things hoped for, the evidence of things not seen.' },
  { reference: '1 Corinthians 13:4', text: 'Charity suffereth long, and is kind; charity envieth not; charity vaunteth not itself, is not puffed up,' },
  { reference: 'Jeremiah 29:11', text: 'For I know the thoughts that I think toward you, saith the LORD, thoughts of peace, and not of evil, to give you an expected end.' },
  { reference: 'Mark 1:41', text: 'And Jesus, moved with compassion, put forth his hand, and touched him, and saith unto him, "I will; be thou clean."' },
  { reference: 'John 1:3', text: 'All things were made by him; and without him was not any thing made that was made.' },
  { reference: 'Bracketed sample', text: 'All things were made by him [that is, by the Word]; and without him was not any thing made that was made.' },
];

export const DEMO_SOURCE = {
  id: 'demo',
  label: 'Built-in KJV sample',
  rows: DEMO_VERSES,
};
