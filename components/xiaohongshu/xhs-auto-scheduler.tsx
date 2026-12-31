"use client";

import { useEffect } from "react";
import {
  startXhsAutoActivityService,
  stopXhsAutoActivityService,
} from "@/lib/xiaohongshu-auto-service";

export function XiaohongshuAutoScheduler() {
  useEffect(() => {
    startXhsAutoActivityService();
    return () => {
      stopXhsAutoActivityService();
    };
  }, []);

  return null;
}
