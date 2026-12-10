"use client";

import Dropdown from "./Dropdown";

interface Props {
  query: string;
  onQueryChange: (query: string) => void;
  dateFilter: string;
  onDateFilterChange: (date: string) => void;
  availableDates: string[];
}

export default function RfpSearchBar({
  query,
  onQueryChange,
  dateFilter,
  onDateFilterChange,
  availableDates,
}: Props) {
  return (
    <div className="rfp-search-bar">
      <div className="rfp-search-bar__input-wrap">
        <input
          type="search"
          placeholder="Search questions and answers…"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          className="u-no-margin--bottom"
        />
      </div>
      <Dropdown
        ariaLabel="RFP date"
        value={dateFilter}
        onChange={onDateFilterChange}
        className="rfp-search-bar__date"
        groups={[
          {
            options: [
              { value: "", label: "All dates" },
              ...availableDates.map((d) => ({ value: d, label: d })),
            ],
          },
        ]}
      />
    </div>
  );
}
