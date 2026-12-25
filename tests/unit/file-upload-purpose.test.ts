/**
 * FileUpload — explicit upload `purpose` propagation.
 *
 * The server rejects uploads without a `purpose` field and never infers the
 * storage namespace from MIME type. This test drives the REAL FileUpload
 * component logic (mocked React hooks so the component function can be invoked
 * in the repo's Node-only Vitest environment) and inspects the actual FormData
 * sent to axios plus the callbacks, hidden inputs and delete arguments.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  del: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  hookStates: new Map<number, unknown>(),
  hookIndex: 0,
}));

vi.mock("axios", () => ({
  default: { post: mocks.post, delete: mocks.del },
}));

vi.mock("@/components/ui/toast", () => ({
  showToast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    info: mocks.toastInfo,
  },
}));

/**
 * Minimal hook runtime for a single component instance. Hook call order is
 * stable (the component has no conditional hooks), so slot indexes persist
 * across manual re-invocations of the component function.
 */
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const slot = mocks.hookIndex++;
      if (!mocks.hookStates.has(slot)) {
        mocks.hookStates.set(
          slot,
          typeof initial === "function"
            ? (initial as () => unknown)()
            : initial
        );
      }
      const setState = (value: unknown) => {
        mocks.hookStates.set(
          slot,
          typeof value === "function"
            ? (value as (prev: unknown) => unknown)(mocks.hookStates.get(slot))
            : value
        );
      };
      return [mocks.hookStates.get(slot), setState];
    },
    useRef: (initial: unknown) => {
      const slot = mocks.hookIndex++;
      if (!mocks.hookStates.has(slot)) {
        mocks.hookStates.set(slot, { current: initial });
      }
      return mocks.hookStates.get(slot);
    },
    useCallback: (fn: unknown) => {
      mocks.hookIndex++;
      return fn;
    },
  };
});

import { FileUpload } from "@/components/ui/file-upload";

const ENDPOINT = "https://storage.test";
const BUCKET = "marloo-bucket";
const ACTIVE_CMS = `${ENDPOINT}/${BUCKET}/public/cms/2025/02/03/hero.jpg`;
const ACTIVE_IMAGE = `${ENDPOINT}/${BUCKET}/public/images/2025/01/02/abc.png`;
const PRIVATE_DOC = `${ENDPOINT}/${BUCKET}/private/documents/2025/scan.png`;

interface HostElement {
  type: string;
  props?: Record<string, unknown>;
}

function collectHostElements(node: unknown, out: HostElement[] = []): HostElement[] {
  if (Array.isArray(node)) {
    for (const child of node) collectHostElements(child, out);
    return out;
  }
  if (node && typeof node === "object" && "props" in node) {
    const element = node as { type?: unknown; props?: Record<string, unknown> };
    if (typeof element.type === "string") {
      out.push({ type: element.type, props: element.props });
    }
    const children = element.props?.children;
    if (children !== undefined) collectHostElements(children, out);
  }
  return out;
}

function resetHooks(): void {
  mocks.hookStates.clear();
  mocks.hookIndex = 0;
}

function renderInstance(props: Parameters<typeof FileUpload>[0]) {
  mocks.hookIndex = 0;
  const element = FileUpload(props);
  return collectHostElements(element);
}

function makeFile(): File {
  return new File(["image-bytes"], "photo.png", { type: "image/png" });
}

async function triggerUpload(
  props: Parameters<typeof FileUpload>[0],
  file: File
) {
  const elements = renderInstance(props);
  const fileInput = elements.find(
    (el) => el.type === "input" && el.props?.type === "file"
  );
  expect(fileInput).toBeDefined();
  const onChange = fileInput!.props?.onChange as (e: unknown) => void;
  onChange({ target: { files: [file], value: file.name } });
  await vi.waitFor(() => expect(mocks.post).toHaveBeenCalled());
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_LIARA_ENDPOINT", ENDPOINT);
  vi.stubEnv("NEXT_PUBLIC_LIARA_BUCKET_NAME", BUCKET);
  vi.stubEnv("LIARA_ENDPOINT", ENDPOINT);
  vi.stubEnv("LIARA_BUCKET_NAME", BUCKET);
  mocks.post.mockReset();
  mocks.del.mockReset();
  mocks.toastSuccess.mockReset();
  mocks.toastError.mockReset();
  mocks.toastInfo.mockReset();
  resetHooks();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("FileUpload purpose propagation", () => {
  it("defaults to product-image and preserves file bytes and callbacks", async () => {
    const uploadResponse = {
      url: ACTIVE_IMAGE,
      key: `public/images/2025/01/02/abc.png`,
      name: "photo.png",
      size: 11,
      mimeType: "image/png",
      category: "image",
    };
    mocks.post.mockResolvedValue({ data: uploadResponse });
    const onUploadComplete = vi.fn();
    const file = makeFile();

    await triggerUpload({ onUploadComplete }, file);

    const [url, formData] = mocks.post.mock.calls[0] as [string, FormData];
    expect(url).toBe("/api/upload");
    expect(formData.get("purpose")).toBe("product-image");
    const sentFile = formData.get("file") as File;
    expect(sentFile.name).toBe("photo.png");
    expect(sentFile.type).toBe("image/png");
    expect(sentFile.size).toBe(file.size);
    await expect(sentFile.text()).resolves.toBe("image-bytes");
    await vi.waitFor(() =>
      expect(onUploadComplete).toHaveBeenCalledWith(uploadResponse)
    );

    // Re-render after state updates: hidden submitted value keeps the
    // ORIGINAL uploaded URL while the preview renders the resolved app route.
    const after = renderInstance({ onUploadComplete });
    const hidden = after.find(
      (el) =>
        el.type === "input" &&
        el.props?.type === "hidden" &&
        el.props?.name === "images"
    );
    expect(hidden?.props?.value).toBe(ACTIVE_IMAGE);
    const preview = after.find((el) => el.type === "img");
    expect(preview?.props?.src).toBe("/public/images/2025/01/02/abc.png");
  });

  it("sends explicit cms-image purpose when requested", async () => {
    mocks.post.mockResolvedValue({
      data: {
        url: ACTIVE_CMS,
        key: "public/cms/2025/02/03/hero.jpg",
        name: "photo.png",
        size: 11,
        mimeType: "image/png",
        category: "image",
      },
    });

    await triggerUpload({ purpose: "cms-image" }, makeFile());

    const [, formData] = mocks.post.mock.calls[0] as [string, FormData];
    expect(formData.get("purpose")).toBe("cms-image");
  });

  it("keeps stored hidden values and delete arguments at the original URL", async () => {
    mocks.del.mockResolvedValue({ data: { success: true } });
    const onDelete = vi.fn();
    const elements = renderInstance({
      existingImages: [ACTIVE_IMAGE, PRIVATE_DOC],
      onDelete,
    });

    const hiddenValues = elements
      .filter(
        (el) =>
          el.type === "input" &&
          el.props?.type === "hidden" &&
          el.props?.name === "images"
      )
      .map((el) => el.props?.value);
    expect(hiddenValues).toEqual([ACTIVE_IMAGE, PRIVATE_DOC]);

    const removeButtons = elements.filter(
      (el) => el.type === "button" && typeof el.props?.onClick === "function"
    );
    expect(removeButtons.length).toBe(2);

    (removeButtons[0].props!.onClick as () => void)();
    await vi.waitFor(() => expect(mocks.del).toHaveBeenCalledTimes(1));
    expect(mocks.del).toHaveBeenCalledWith("/api/upload", {
      data: { key: ACTIVE_IMAGE },
    });
    expect(onDelete).toHaveBeenCalledWith(ACTIVE_IMAGE);
  });
});
