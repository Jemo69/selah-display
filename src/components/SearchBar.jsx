import React from 'react';
import { Input } from "@/components/ui/input";
import { Search, ChevronUp, ChevronDown, X, Monitor, Eye, EyeOff } from 'lucide-react';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('SearchBar');

const SearchBar = ({
  darkMode,
  searchQuery,
  onSearch,
  totalMatches,
  currentMatchIndex,
  onPrev,
  onNext,
  onClear,
  isOutputOn,
  onToggleOutput,
  showSelectedLineHighlight,
  onToggleSelectedLineHighlight,
}) => {
  logger.info('SearchBar mounted');
  return (
    <div className="w-full">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          type="text"
          placeholder="Search loaded lyrics..."
          value={searchQuery}
          onChange={(e) => onSearch(e.target.value)}
          data-search-input
          className="w-full rounded-lg border-border bg-card pl-9 pr-3 text-foreground placeholder:text-muted-foreground"
        />
      </div>

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 min-h-8">
        <div className="flex items-center gap-1">
          {searchQuery && totalMatches > 0 && <>
            <button onClick={onPrev} className="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-secondary transition-colors" title="Previous match (Shift+Up)" aria-label="Previous match"><ChevronUp className="w-4 h-4" /></button>
            <button onClick={onNext} className="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-secondary transition-colors" title="Next match (Shift+Down)" aria-label="Next match"><ChevronDown className="w-4 h-4" /></button>
          </>}
          {searchQuery && <>
            <span className="ml-1 text-xs font-medium text-muted-foreground">{totalMatches > 0 ? `Result ${currentMatchIndex + 1} of ${totalMatches}` : 'No matches found'}</span>
            <button onClick={onClear} className="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-secondary transition-colors" title="Clear search" aria-label="Clear search"><X className="w-4 h-4" /></button>
          </>}
        </div>
        <div className="flex items-center gap-1.5">
          {onToggleSelectedLineHighlight && <button type="button" onClick={() => onToggleSelectedLineHighlight(!showSelectedLineHighlight)} className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-semibold transition-colors ${showSelectedLineHighlight ? 'border-primary/50 bg-primary/15 text-primary hover:bg-primary/25' : 'border-border bg-secondary/50 text-muted-foreground hover:bg-secondary'}`} title={showSelectedLineHighlight ? 'Hide selected lyric highlight' : 'Show selected lyric highlight'}>{showSelectedLineHighlight ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}{showSelectedLineHighlight ? 'Highlight on' : 'Highlight off'}</button>}
          {onToggleOutput && <button type="button" onClick={() => onToggleOutput(!isOutputOn)} className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-semibold transition-colors ${isOutputOn ? (darkMode ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25' : 'border-emerald-600 bg-emerald-50 text-emerald-700 hover:bg-emerald-100') : (darkMode ? 'border-rose-500/50 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20' : 'border-rose-300 bg-rose-50 text-rose-700 hover:bg-rose-100')}`} title={isOutputOn ? 'Hide output displays' : 'Show output displays'}><Monitor className="w-3.5 h-3.5" />{isOutputOn ? 'Display live' : 'Display hidden'}</button>}
        </div>
      </div>
    </div>
  );
};

export default SearchBar;
