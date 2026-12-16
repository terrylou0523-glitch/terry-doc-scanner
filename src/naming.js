/**
 * Quick Filename & Tag Template Manager (`src/naming.js`)
 * Pre-seeded with HK tutoring tags (DSE, P1-P6, S3, Math, M2, Chem, Phys, Bio, Hist, WS, Mock, Book)
 * plus custom tag add/remove and live safe .pdf filename preview.
 */

const NAMING_KEY = 'terry_scanner_naming_v1';

export const PRESET_TAGS = [
  'DSE',
  'P1',
  'P2',
  'P3',
  'P4',
  'P5',
  'P6',
  'S3',
  'Math',
  'M2',
  'Chem',
  'Phys',
  'Bio',
  'Hist',
  'WS',
  'Mock',
  'Note',
  'Book',
];

export class NamingManager {
  constructor() {
    const saved = this._load();
    this.customTags = saved.customTags || [];
    this.selectedTags = saved.selectedTags || ['DSE', 'Chem'];
    this.customTitle = saved.customTitle || '';
    this.includeDate = saved.includeDate ?? true;
  }

  _load() {
    try {
      const raw = localStorage.getItem(NAMING_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  _save() {
    try {
      localStorage.setItem(
        NAMING_KEY,
        JSON.stringify({
          customTags: this.customTags,
          selectedTags: this.selectedTags,
          customTitle: this.customTitle,
          includeDate: this.includeDate,
        })
      );
    } catch {
      // Ignore storage limits
    }
  }

  getAllTags() {
    const set = new Set(PRESET_TAGS);
    for (const t of this.customTags) set.add(t);
    return Array.from(set);
  }

  isPreset(tag) {
    return PRESET_TAGS.includes(tag);
  }

  toggleTag(tag) {
    const idx = this.selectedTags.indexOf(tag);
    if (idx >= 0) {
      this.selectedTags.splice(idx, 1);
    } else {
      this.selectedTags.push(tag);
    }
    this._save();
  }

  addCustomTag(rawTag) {
    const clean = String(rawTag || '')
      .trim()
      .replace(/[\\/:*?"<>|]/g, '')
      .slice(0, 24);
    if (!clean) return null;
    if (!PRESET_TAGS.includes(clean) && !this.customTags.includes(clean)) {
      this.customTags.push(clean);
    }
    if (!this.selectedTags.includes(clean)) {
      this.selectedTags.push(clean);
    }
    this._save();
    return clean;
  }

  removeCustomTag(tag) {
    this.customTags = this.customTags.filter((t) => t !== tag);
    this.selectedTags = this.selectedTags.filter((t) => t !== tag);
    this._save();
  }

  setCustomTitle(val) {
    this.customTitle = String(val || '').slice(0, 60);
    this._save();
  }

  setIncludeDate(flag) {
    this.includeDate = Boolean(flag);
    this._save();
  }

  buildBaseTitle(now = new Date()) {
    const parts = [...this.selectedTags];
    const cleanTitle = this.customTitle
      .trim()
      .replace(/\s+/g, '_')
      .replace(/[\\/:*?"<>|]/g, '');
    if (cleanTitle) parts.push(cleanTitle);

    if (this.includeDate) {
      const y = now.getFullYear();
      const m = String(now.getMonth() + 1).padStart(2, '0');
      const d = String(now.getDate()).padStart(2, '0');
      parts.push(`${y}-${m}-${d}`);
    }

    if (parts.length === 0) {
      return 'Scan';
    }
    return parts.join('_').replace(/_+/g, '_');
  }

  buildFilename(now = new Date()) {
    const base = this.buildBaseTitle(now).replace(/\.pdf$/i, '');
    return `${base}.pdf`;
  }
}
