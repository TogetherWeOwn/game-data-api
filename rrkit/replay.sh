W=$(mktemp -d); export GIT_TERMINAL_PROMPT=0; git clone -q --no-checkout https://github.com/TogetherWeOwn/game-data-api.git $W/r; git -C $W/r fetch -q origin pull/390/head
exec bash rrkit/kit/run.sh $W/r 431f0c5c07592c5dea9c398ef58f61d805ae15a2 dfa3c697bf7f96c7b040f5fbb38c4a4ea7b2d144
