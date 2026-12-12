import { createSignal, onCleanup, onMount, type JSX } from "solid-js";

export function posterZoom(imageRatio: number, frameRatio: number): number {
  const zoom = Math.max(imageRatio / frameRatio, frameRatio / imageRatio);
  return Math.min(zoom, 1 / 0.67);
}

export function PosterArtwork(props: { children: JSX.Element }) {
  const [zoom, setZoom] = createSignal(1);
  let container!: HTMLDivElement;

  onMount(() => {
    const updateZoom = () => {
      const image = container.querySelector("img");
      const { width, height } = container.getBoundingClientRect();
      if (image?.naturalWidth && image.naturalHeight && width && height) {
        setZoom(posterZoom(image.naturalWidth / image.naturalHeight, width / height));
      }
    };
    const observer = new ResizeObserver(updateZoom);
    observer.observe(container);
    container.addEventListener("load", updateZoom, true);
    updateZoom();
    onCleanup(() => {
      observer.disconnect();
      container.removeEventListener("load", updateZoom, true);
    });
  });

  return (
    <div
      ref={container}
      class="absolute inset-0 overflow-hidden [&_img]:transition-transform [&_img]:duration-300 [&_img]:ease-out [&_img]:scale-[var(--poster-zoom)] group-hover:[&_img]:scale-100 motion-reduce:[&_img]:transition-none"
      style={{ "--poster-zoom": zoom() }}
    >
      {props.children}
    </div>
  );
}
