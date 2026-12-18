"use client";

import { useDocsSearch } from "fumadocs-core/search/client";
import {
  SearchDialog,
  SearchDialogClose,
  SearchDialogContent,
  SearchDialogHeader,
  SearchDialogIcon,
  SearchDialogInput,
  SearchDialogList,
  SearchDialogOverlay,
  type SharedProps,
} from "fumadocs-ui/components/dialog/search";
import { useEffect } from "react";
import { warmSearch, workerSearchClient } from "./search-client";

/** Docs search that queries a prebuilt index in a Web Worker. A keystroke makes no network request. */
export default function WorkerSearchDialog(props: SharedProps) {
  const { search, setSearch, query } = useDocsSearch({ client: workerSearchClient, delayMs: 0 });

  useEffect(() => {
    if (props.open) warmSearch();
  }, [props.open]);

  return (
    <SearchDialog
      search={search}
      onSearchChange={setSearch}
      isLoading={query.isLoading}
      {...props}
    >
      <SearchDialogOverlay />
      <SearchDialogContent>
        <SearchDialogHeader>
          <SearchDialogIcon />
          <SearchDialogInput />
          <SearchDialogClose />
        </SearchDialogHeader>
        <SearchDialogList items={query.data !== "empty" ? query.data : null} />
      </SearchDialogContent>
    </SearchDialog>
  );
}
