export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export {
  forwardUpstream as GET, forwardUpstream as HEAD, forwardUpstream as POST, forwardUpstream as PUT,
  forwardUpstream as PATCH, forwardUpstream as DELETE, forwardUpstream as OPTIONS,
} from "@/server/upstream";
