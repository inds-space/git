import { useEffect } from "preact/hooks";
import { title } from "../lib/format";
import { Button, Empty } from "../ui/core";

export function NotFound() {
  useEffect(() => title("Not found"), []);
  return (
    <div class="container page">
      <Empty icon="search" title="This page doesn't exist">
        <p>Check the address, or head back to your repositories.</p>
        <Button href="/">Go home</Button>
      </Empty>
    </div>
  );
}
