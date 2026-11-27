.PHONY: up down logs ps test clean

up:
	docker compose up --build -d

down:
	docker compose down

logs:
	docker compose logs -f --tail=100

ps:
	docker compose ps

test:
	python3 tests/smoke_test.py

clean:
	docker compose down -v --remove-orphans
