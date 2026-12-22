/*
 * Moves the wall clock 400 days ahead for the processes that preload it, which is past the longest
 * plan history window. libfaketime 0.9.10 hangs workerd at start.
 */
#define _GNU_SOURCE
#include <sys/syscall.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#define AHEAD_SECONDS (400L * 24 * 60 * 60)

int clock_gettime(clockid_t id, struct timespec *ts) {
  int result = syscall(SYS_clock_gettime, id, ts);
  if (result == 0 && (id == CLOCK_REALTIME || id == CLOCK_REALTIME_COARSE)) ts->tv_sec += AHEAD_SECONDS;
  return result;
}

int gettimeofday(struct timeval *restrict tv, void *restrict tz) {
  struct timespec now;
  int result = clock_gettime(CLOCK_REALTIME, &now);
  if (tv) {
    tv->tv_sec = now.tv_sec;
    tv->tv_usec = now.tv_nsec / 1000;
  }
  return result;
}

time_t time(time_t *out) {
  struct timespec now;
  clock_gettime(CLOCK_REALTIME, &now);
  if (out) *out = now.tv_sec;
  return now.tv_sec;
}
