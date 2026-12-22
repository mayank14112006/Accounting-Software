import { NextRequest, NextResponse } from "next/server";

const AUTH_COOKIE_NAME = "acc_session";

function isPublicPath(pathname: string): boolean {
  if (pathname === "/login") return true;
  if (pathname.startsWith("/api/auth/")) return true;
  if (pathname === "/api/health") return true;
  if (pathname.startsWith("/_next/")) return true;
  if (pathname === "/favicon.ico") return true;
  return false;
}

/** Marks a request as a customer's view-only page. Only this file may set the mark. */
const PUBLIC_PAGE_HEADER = "x-public-page";
/** The address being opened, passed on so the permission check knows which screen it is guarding. */
const PATH_HEADER = "x-app-pathname";
const SEARCH_HEADER = "x-app-search";

export function middleware(req: NextRequest) {
  const { pathname, search } = req.nextUrl;
  // The mark is always decided here: anything a visitor sends under that name is thrown away,
  // so no other page can be opened without signing in by forging it.
  const requestHeaders = new Headers(req.headers);
  requestHeaders.delete(PUBLIC_PAGE_HEADER);
  // These two are always written here, so a visitor cannot pretend to be opening another screen.
  requestHeaders.set(PATH_HEADER, pathname);
  requestHeaders.set(SEARCH_HEADER, search);
  if (pathname.startsWith("/p/")) {
    requestHeaders.set(PUBLIC_PAGE_HEADER, "1");
    return NextResponse.next({ request: { headers: requestHeaders } });
  }
  if (isPublicPath(pathname)) {
    return NextResponse.next({ request: { headers: requestHeaders } });
  }

  const token = req.cookies.get(AUTH_COOKIE_NAME)?.value;
  if (!token) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json(
        { error: "Please sign in to access this data." },
        { status: 401 }
      );
    }
    const loginUrl = req.nextUrl.clone();
    loginUrl.pathname = "/login";
    loginUrl.search = `?next=${encodeURIComponent(pathname + search)}`;
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next({ request: { headers: requestHeaders } });
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
