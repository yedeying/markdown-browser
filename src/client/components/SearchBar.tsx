import type { FunctionalComponent, Ref } from 'preact'
import type { SearchType } from '../hooks/useSearch.js'
import Icon from './ui/Icon.js'

interface Props {
  query: string
  onQueryChange: (q: string) => void
  searchType: SearchType
  onTypeChange: (t: SearchType) => void
  loading?: boolean
  inputRef?: Ref<HTMLInputElement>
}

const SearchBar: FunctionalComponent<Props> = ({
  query,
  onQueryChange,
  searchType,
  onTypeChange,
  loading,
  inputRef,
}) => {
  return (
    <div class="search-container">
      <div class="search-input-wrap">
        <input
          ref={inputRef}
          type="text"
          name="vmd-file-search"
          class="search-input"
          data-testid="search-input"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellcheck={false}
          aria-autocomplete="none"
          data-form-type="other"
          data-lpignore="true"
          data-1p-ignore="true"
          placeholder={searchType === 'name' ? '搜索文件名 (⌘P)...' : '全文搜索...'}
          value={query}
          onInput={(e) => onQueryChange((e.target as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              onQueryChange('')
              ;(e.target as HTMLInputElement).blur()
            }
          }}
        />
        {query && (
          <button
            type="button"
            class="search-clear-btn"
            data-testid="search-clear-btn"
            aria-label="清空搜索"
            title="清空搜索"
            onClick={() => onQueryChange('')}
          >
            <Icon name="x" size={13} aria-hidden="true" />
          </button>
        )}
      </div>
      <button
        class={`btn search-type-btn ${searchType === 'content' ? 'active' : ''}`}
        onClick={() => onTypeChange(searchType === 'name' ? 'content' : 'name')}
        title={searchType === 'name' ? '切换到全文搜索' : '切换到文件名搜索'}
      >
        {loading ? '...' : searchType === 'name' ? '名' : '文'}
      </button>
    </div>
  )
}

export default SearchBar
